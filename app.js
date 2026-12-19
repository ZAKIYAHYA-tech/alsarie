/*
 * الدعم السريع للتوزيع — النسخة الأولية 0.1
 * app.js: رسم الكتل السكنية التشغيلية وترقيمها وحفظها محلياً في المتصفح.
 *
 * شكل البيانات (جاهز للانتقال لاحقاً إلى PostGIS):
 *   block = { id, district, number, status, geometry (GeoJSON Polygon, WGS84), createdAt, updatedAt }
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'alsarie_blocks_v1';
  var CORRUPT_KEY = 'alsarie_blocks_v1_corrupt';
  var FORMAT = 'alsarie-blocks';
  var VERSION = 1;
  var DEFAULT_DISTRICT = 'حي تجريبي';
  var MAP_CENTER = [34.8617, -1.7306]; // مركز تقريبي لمدينة مغنية فقط
  var MAP_ZOOM = 14;
  var MAX_BLOCKS = 2000;
  var MAX_POINTS = 5000;
  var MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  var POLY_STYLE = { color: '#176b55', weight: 2, fillColor: '#176b55', fillOpacity: 0.25 };

  var blocks = [];
  var counters = Object.create(null); // آخر رقم أُعطي لكل حي (لا يُعاد استعمال الأرقام المحذوفة)
  var layers = Object.create(null);   // id -> طبقة الخريطة
  var map = null;
  var drawnItems = null;
  var saveWarned = false;

  function $(id) { return document.getElementById(id); }

  /* ---------- أدوات مساعدة ---------- */

  function injectStyles() {
    var s = document.createElement('style');
    s.textContent =
      '.block-label{background:#172b3a;color:#fff;border:0;box-shadow:none;font-weight:bold;font-size:13px;padding:2px 8px;border-radius:12px}' +
      '.block-label:before{display:none}' +
      '.block-item .view-btn{background:#e8eef2;color:#233746}' +
      '.block-actions{display:flex;gap:6px}' +
      '#toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:#172b3a;color:#fff;padding:11px 16px;border-radius:8px;font-size:13px;z-index:9999;max-width:90%;line-height:1.7;display:none}' +
      '#toast.error{background:#a83333}';
    document.head.appendChild(s);
  }

  var toastTimer = null;
  function toast(message, isError) {
    var t = $('toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'toast';
      t.setAttribute('role', 'status');
      document.body.appendChild(t);
    }
    t.textContent = message;
    t.className = isError ? 'error' : '';
    t.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.style.display = 'none'; }, isError ? 6000 : 3500);
  }

  function uid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'b-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function nowIso() { return new Date().toISOString(); }

  function cleanName(value) {
    var v = String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 50);
    return v || DEFAULT_DISTRICT;
  }

  function round6(n) { return Math.round(n * 1e6) / 1e6; }

  function nextNumber(district) {
    counters[district] = (counters[district] || 0) + 1;
    return counters[district];
  }

  function recomputeCounters() {
    blocks.forEach(function (b) {
      if (!counters[b.district] || counters[b.district] < b.number) counters[b.district] = b.number;
    });
  }

  function findBlock(id) {
    for (var i = 0; i < blocks.length; i++) if (blocks[i].id === id) return blocks[i];
    return null;
  }

  // مساحة تقريبية بالمتر المربع (إسقاط مستوٍ محلي، كافٍ لحجم كتلة سكنية)
  function approxArea(geometry) {
    var ring = geometry.coordinates[0];
    var lat0 = 0, i;
    for (i = 0; i < ring.length; i++) lat0 += ring[i][1];
    lat0 = (lat0 / ring.length) * Math.PI / 180;
    var kx = 111320 * Math.cos(lat0), ky = 110540, sum = 0;
    for (i = 0; i < ring.length - 1; i++) {
      var x1 = ring[i][0] * kx, y1 = ring[i][1] * ky;
      var x2 = ring[i + 1][0] * kx, y2 = ring[i + 1][1] * ky;
      sum += x1 * y2 - x2 * y1;
    }
    return Math.abs(sum) / 2;
  }

  /* ---------- التحقق من البيانات ---------- */

  function cleanGeometry(geometry) {
    if (!geometry || geometry.type !== 'Polygon' || !Array.isArray(geometry.coordinates) ||
        !Array.isArray(geometry.coordinates[0])) return null;
    var ring = geometry.coordinates[0];
    if (ring.length < 4 || ring.length > MAX_POINTS) return null;
    var out = [];
    for (var i = 0; i < ring.length; i++) {
      var p = ring[i];
      if (!Array.isArray(p) || p.length < 2 || typeof p[0] !== 'number' || typeof p[1] !== 'number') return null;
      var lng = p[0], lat = p[1];
      if (!isFinite(lng) || !isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 90) return null;
      out.push([round6(lng), round6(lat)]);
    }
    var f = out[0], l = out[out.length - 1];
    if (f[0] !== l[0] || f[1] !== l[1]) out.push([f[0], f[1]]);
    return { type: 'Polygon', coordinates: [out] };
  }

  function validDate(v) {
    return (typeof v === 'string' && !isNaN(Date.parse(v))) ? v : nowIso();
  }

  // يحوّل بيانات خارجية (من التخزين أو من ملف) إلى بيانات سليمة أو يرمي خطأ بالعربية
  function normalizeData(data) {
    if (!data || typeof data !== 'object' || data.format !== FORMAT || !Array.isArray(data.blocks)) {
      throw new Error('الملف ليس نسخة احتياطية صالحة لهذا التطبيق.');
    }
    if (data.blocks.length > MAX_BLOCKS) {
      throw new Error('عدد الكتل في الملف أكبر من الحد المسموح (' + MAX_BLOCKS + ').');
    }
    var seenIds = Object.create(null);
    var usedNumbers = Object.create(null);
    var result = [];
    var skipped = 0;
    var pendingNumber = [];

    data.blocks.forEach(function (raw) {
      if (!raw || typeof raw !== 'object') { skipped++; return; }
      var geometry = cleanGeometry(raw.geometry);
      if (!geometry) { skipped++; return; }
      var id = (typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 80) ? raw.id : uid();
      if (seenIds[id]) id = uid();
      seenIds[id] = true;
      var district = cleanName(raw.district);
      var number = raw.number;
      var key = district + '|' + number;
      var numberOk = typeof number === 'number' && isFinite(number) && Math.floor(number) === number &&
                     number > 0 && number < 1e6 && !usedNumbers[key];
      if (numberOk) usedNumbers[key] = true;
      var block = {
        id: id,
        district: district,
        number: numberOk ? number : 0,
        status: 'draft',
        geometry: geometry,
        createdAt: validDate(raw.createdAt),
        updatedAt: validDate(raw.updatedAt)
      };
      if (!numberOk) pendingNumber.push(block);
      result.push(block);
    });

    var cnt = Object.create(null);
    if (data.counters && typeof data.counters === 'object') {
      Object.keys(data.counters).forEach(function (k) {
        var v = data.counters[k];
        if (typeof v === 'number' && isFinite(v) && v >= 0 && Math.floor(v) === v && v < 1e6) cnt[cleanName(k)] = v;
      });
    }
    result.forEach(function (b) {
      if (!cnt[b.district] || cnt[b.district] < b.number) cnt[b.district] = b.number;
    });
    pendingNumber.forEach(function (b) {
      cnt[b.district] = (cnt[b.district] || 0) + 1;
      b.number = cnt[b.district];
    });

    return { blocks: result, counters: cnt, districtName: cleanName(data.districtName), skipped: skipped };
  }

  /* ---------- الحفظ والتحميل ---------- */

  function serialize() {
    var cnt = {};
    Object.keys(counters).forEach(function (k) { cnt[k] = counters[k]; });
    return {
      format: FORMAT,
      version: VERSION,
      savedAt: nowIso(),
      districtName: cleanName($('districtName').value),
      counters: cnt,
      blocks: blocks
    };
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(serialize()));
      return true;
    } catch (err) {
      return false;
    }
  }

  function persist() {
    if (!save() && !saveWarned) {
      saveWarned = true;
      toast('تعذر الحفظ داخل المتصفح (ربما التخزين ممنوع أو ممتلئ). صدّر نسخة احتياطية الآن حتى لا تضيع الكتل.', true);
    }
  }

  function applyData(normalized) {
    blocks = normalized.blocks;
    counters = normalized.counters;
    $('districtName').value = normalized.districtName;
    rebuild();
  }

  function load() {
    var raw = null;
    try { raw = localStorage.getItem(STORAGE_KEY); } catch (err) { return; }
    if (!raw) return;
    try {
      applyData(normalizeData(JSON.parse(raw)));
    } catch (err) {
      try { localStorage.setItem(CORRUPT_KEY, raw); } catch (e2) { /* لا شيء */ }
      toast('تعذرت قراءة المسودة المحفوظة. حُفظت نسخة منها جانباً ولم تُحذف.', true);
    }
  }

  /* ---------- الخريطة والكتل ---------- */

  function addLayer(block) {
    var ring = block.geometry.coordinates[0].slice(0, -1);
    var latlngs = ring.map(function (c) { return [c[1], c[0]]; });
    var poly = L.polygon(latlngs, POLY_STYLE);
    poly.blockId = block.id;
    poly.bindTooltip(String(block.number), {
      permanent: true, direction: 'center', className: 'block-label', opacity: 1
    });
    drawnItems.addLayer(poly);
    layers[block.id] = poly;
  }

  function rebuild() {
    drawnItems.clearLayers();
    layers = Object.create(null);
    blocks.forEach(addLayer);
    render();
  }

  function render() {
    var box = $('blocks');
    box.textContent = '';
    if (!blocks.length) {
      var empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = 'لم تُرسم أي كتلة بعد.';
      box.appendChild(empty);
      return;
    }
    var sorted = blocks.slice().sort(function (a, b) {
      var c = a.district.localeCompare(b.district, 'ar');
      return c !== 0 ? c : a.number - b.number;
    });
    sorted.forEach(function (b) {
      var item = document.createElement('div');
      item.className = 'block-item';

      var info = document.createElement('div');
      var title = document.createElement('strong');
      title.textContent = 'الكتلة ' + b.number;
      var small = document.createElement('small');
      small.textContent = b.district + ' • مساحة تقريبية ' + Math.round(approxArea(b.geometry)) + ' م²';
      info.appendChild(title);
      info.appendChild(small);

      var actions = document.createElement('div');
      actions.className = 'block-actions';

      var view = document.createElement('button');
      view.type = 'button';
      view.className = 'view-btn';
      view.textContent = 'عرض';
      view.addEventListener('click', function () {
        var layer = layers[b.id];
        if (layer) map.fitBounds(layer.getBounds().pad(0.3));
      });

      var del = document.createElement('button');
      del.type = 'button';
      del.textContent = 'حذف';
      del.addEventListener('click', function () { deleteBlock(b.id); });

      actions.appendChild(view);
      actions.appendChild(del);
      item.appendChild(info);
      item.appendChild(actions);
      box.appendChild(item);
    });
  }

  function deleteBlock(id) {
    var b = findBlock(id);
    if (!b) return;
    if (!window.confirm('حذف الكتلة ' + b.number + ' من ' + b.district + '؟ لن يُعاد استعمال رقمها.')) return;
    if (layers[id]) { drawnItems.removeLayer(layers[id]); delete layers[id]; }
    blocks = blocks.filter(function (x) { return x.id !== id; });
    persist();
    render();
    toast('حُذفت الكتلة ' + b.number + '.');
  }

  function clearAll() {
    if (!blocks.length) { toast('لا توجد كتل لحذفها.'); return; }
    if (!window.confirm('سيتم حذف كل الكتل من هذه المسودة وإعادة الترقيم من البداية. يُنصح بتصدير نسخة احتياطية أولاً. هل تريد المتابعة؟')) return;
    blocks = [];
    counters = Object.create(null);
    rebuild();
    persist();
    toast('حُذفت كل الكتل.');
  }

  /* ---------- التصدير والاستيراد ---------- */

  function exportBackup() {
    if (!blocks.length) { toast('لا توجد كتل لتصديرها.'); return; }
    var json = JSON.stringify(serialize(), null, 2);
    var blob = new Blob([json], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'alsarie-blocks-' + nowIso().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    toast('تم تصدير ' + blocks.length + ' كتلة.');
  }

  function importBackup(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) { toast('الملف كبير جداً.', true); return; }
    var reader = new FileReader();
    reader.onerror = function () { toast('تعذرت قراءة الملف.', true); };
    reader.onload = function () {
      var normalized;
      try {
        normalized = normalizeData(JSON.parse(String(reader.result)));
      } catch (err) {
        toast(err instanceof SyntaxError ? 'الملف تالف أو ليس بصيغة JSON.' : err.message, true);
        return;
      }
      if (blocks.length && !window.confirm('سيتم استبدال المسودة الحالية (' + blocks.length + ' كتلة) بالنسخة المستوردة (' + normalized.blocks.length + ' كتلة). هل تريد المتابعة؟')) return;
      applyData(normalized);
      persist();
      fitToBlocks();
      toast('تم استيراد ' + normalized.blocks.length + ' كتلة' +
            (normalized.skipped ? ' وتجاهل ' + normalized.skipped + ' عنصراً غير صالح' : '') + '.',
            normalized.skipped > 0);
    };
    reader.readAsText(file);
  }

  function fitToBlocks() {
    if (!blocks.length) return;
    var b = drawnItems.getBounds();
    if (b && b.isValid && b.isValid()) map.fitBounds(b.pad(0.2));
  }

  /* ---------- التهيئة ---------- */

  function localizeDraw() {
    if (!L.drawLocal) return;
    try {
      var d = L.drawLocal;
      d.draw.toolbar.actions.title = 'إلغاء الرسم';
      d.draw.toolbar.actions.text = 'إلغاء';
      d.draw.toolbar.finish.title = 'إنهاء الرسم';
      d.draw.toolbar.finish.text = 'إنهاء';
      d.draw.toolbar.undo.title = 'حذف آخر نقطة';
      d.draw.toolbar.undo.text = 'حذف آخر نقطة';
      d.draw.toolbar.buttons.polygon = 'ارسم كتلة';
      d.draw.handlers.polygon.tooltip.start = 'انقر لبدء رسم الكتلة';
      d.draw.handlers.polygon.tooltip.cont = 'انقر لمتابعة الرسم';
      d.draw.handlers.polygon.tooltip.end = 'انقر على النقطة الأولى لإنهاء الكتلة';
      d.edit.toolbar.actions.save.title = 'حفظ التعديلات';
      d.edit.toolbar.actions.save.text = 'حفظ';
      d.edit.toolbar.actions.cancel.title = 'إلغاء التعديلات';
      d.edit.toolbar.actions.cancel.text = 'إلغاء';
      d.edit.toolbar.buttons.edit = 'تعديل الكتل';
      d.edit.toolbar.buttons.editDisabled = 'لا توجد كتل للتعديل';
      d.edit.handlers.edit.tooltip.text = 'اسحب النقاط لتعديل الكتلة';
      d.edit.handlers.edit.tooltip.subtext = 'انقر "إلغاء" للتراجع';
    } catch (err) { /* الترجمة اختيارية */ }
  }

  function initMap() {
    map = L.map('map').setView(MAP_CENTER, MAP_ZOOM);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; مساهمو <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);

    drawnItems = L.featureGroup().addTo(map);
    localizeDraw();
    map.addControl(new L.Control.Draw({
      position: 'topright',
      draw: {
        polygon: { allowIntersection: false, showArea: false, shapeOptions: POLY_STYLE },
        polyline: false, rectangle: false, circle: false, marker: false, circlemarker: false
      },
      edit: { featureGroup: drawnItems, remove: false }
    }));

    map.on('draw:created', function (e) {
      var geometry = cleanGeometry(e.layer.toGeoJSON().geometry);
      if (!geometry) { toast('تعذر قبول هذا الرسم. حاول رسم الكتلة من جديد.', true); return; }
      var district = cleanName($('districtName').value);
      var t = nowIso();
      var block = {
        id: uid(), district: district, number: nextNumber(district), status: 'draft',
        geometry: geometry, createdAt: t, updatedAt: t
      };
      blocks.push(block);
      addLayer(block);
      persist();
      render();
      toast('أُضيفت الكتلة ' + block.number + ' في ' + district + '.');
    });

    map.on('draw:edited', function (e) {
      e.layers.eachLayer(function (layer) {
        var b = findBlock(layer.blockId);
        if (!b) return;
        var geometry = cleanGeometry(layer.toGeoJSON().geometry);
        if (geometry) { b.geometry = geometry; b.updatedAt = nowIso(); }
      });
      persist();
      render();
      toast('حُفظت التعديلات.');
    });
  }

  function init() {
    injectStyles();
    if (typeof L === 'undefined' || !L.Control || !L.Control.Draw) {
      $('map').textContent = 'تعذر تحميل مكتبة الخريطة. تأكد من اتصال الإنترنت ثم أعد تحميل الصفحة.';
      return;
    }
    initMap();
    load();
    fitToBlocks();
    render();

    $('saveBtn').addEventListener('click', function () {
      if (save()) toast('تم حفظ ' + blocks.length + ' كتلة على هذا الجهاز.');
      else toast('تعذر الحفظ داخل المتصفح. صدّر نسخة احتياطية.', true);
    });
    $('exportBtn').addEventListener('click', exportBackup);
    $('clearBtn').addEventListener('click', clearAll);
    $('importFile').addEventListener('change', function (e) {
      importBackup(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
    $('districtName').addEventListener('change', function () {
      this.value = cleanName(this.value);
      persist();
    });
  }

  init();
})();
