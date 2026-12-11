/* 워치 기록 가져오기
 *  1) 운동 파일(.gpx / .tcx) : 갤럭시워치(삼성헬스 'GPX로 내보내기'), Strava, 가민 등에서 내보낸 파일
 *  2) 단축어 붙여넣기         : 애플워치 → 아이폰 '단축어'가 만든 'fitlog:' 텍스트를 붙여넣기
 *  3) 주소로 가져오기         : https://…/?import=fitlog&type=Running&km=5&sec=1800 형태로 열기
 * 웹앱은 건강 앱/헬스 커넥트를 직접 읽을 수 없어서, 위 방식으로 기록을 받아 확인 후 저장합니다.
 */
'use strict';

/* =====================================================================
 * 1. 운동 종류 매핑 (워치 앱의 영문/한글 이름 → 핏로그 종류)
 * ===================================================================== */
const ACTIVITY_MAP = [
  [/table.?tennis|탁구/i, '탁구'],
  [/run|러닝|달리기|조깅|jog/i, 'run'],
  [/strength|weight|웨이트|근력|헬스/i, 'weight'],
  [/swim|수영/i, '수영'],
  [/badminton|배드민턴/i, '배드민턴'],
  [/tennis|테니스/i, '테니스'],
  [/soccer|football|futsal|축구|풋살/i, '축구·풋살'],
  [/basketball|농구/i, '농구'],
  [/volleyball|배구/i, '배구'],
  [/cycl|bik|ride|자전거|사이클/i, '자전거'],
  [/hik|mountain|등산/i, '등산'],
  [/walk|걷기|산책/i, '걷기'],
  [/yoga|요가/i, '요가'],
  [/pilates|필라테스/i, '필라테스'],
  [/climb|클라이밍/i, '클라이밍'],
  [/golf|골프/i, '골프'],
  [/box|복싱/i, '복싱'],
  [/crossfit|hiit|cross.?training|interval|크로스핏|서킷/i, '크로스핏'],
  [/ski|snowboard|스키|보드/i, '스키·보드'],
];
function mapActivity(name) {
  const s = String(name || '').trim();
  for (const [re, v] of ACTIVITY_MAP) {
    if (re.test(s)) return v === 'run' || v === 'weight' ? { kind: v } : { kind: 'other', sport: v };
  }
  return s ? { kind: 'other', sport: s.slice(0, 20) } : { kind: 'run' };
}

/* =====================================================================
 * 2. 가져온 기록 → 확인 화면 열기
 *    rec = { activity, date, durationSec, distanceKm, kcal, avgHr, maxHr, route, splits }
 * ===================================================================== */
function openImported(rec) {
  const a = mapActivity(rec.activity);
  const date = rec.date || today();
  const kcal = rec.kcal > 0 ? Math.round(rec.kcal) : '';
  const hr = rec.avgHr > 0 ? Math.round(rec.avgHr) : '';
  sheets.slice().reverse().forEach((s) => closeSheet(s.key, true));
  ui.selDate = date;
  const d0 = parseYmd(date);
  ui.month = { y: d0.getFullYear(), m: d0.getMonth() };

  if (a.kind === 'run') {
    const draft = newRunDraft(date);
    Object.assign(draft, {
      title: '러닝', source: 'watch', distanceKm: rec.distanceKm ? Math.round(rec.distanceKm * 100) / 100 : '',
      durationSec: Math.round(rec.durationSec || 0), calories: kcal, calManual: kcal !== '', avgHr: hr,
      route: rec.route && rec.route.length > 1 ? simplifyRoute(rec.route) : null, splits: rec.splits && rec.splits.length ? rec.splits : null,
    });
    renderView();
    openRunForm(draft);
    toast('⌚ 워치 기록을 불러왔어요. 확인 후 저장을 눌러 주세요');
    return;
  }

  if (a.kind === 'weight') {
    // 같은 날 웨이트 기록이 있으면 시간·칼로리만 붙이고, 없으면 새로 만듦
    const min = Math.max(1, Math.round((rec.durationSec || 0) / 60));
    let w = workoutsOn(date).filter((x) => x.type === 'weight').pop();
    if (!w) {
      w = createWeightWorkout(date, '웨이트', []);
      w.startedAt = null;
      w.memo = '⌚ 워치에서 가져온 기록 · 아래에서 운동 종목을 추가하세요';
      w.finished = true;
    }
    w.durationMin = min;
    w.watch = { kcal: kcal || null, avgHr: hr || null };
    if (w.startedAt && !w.finished) w.startedAt = Date.now() - min * 60000;
    Store.save();
    renderView();
    openWeightEditor(w.id);
    toast(`⌚ 웨이트 ${min}분${kcal ? ` · ${kcal}kcal` : ''}를 기록에 반영했어요`);
    return;
  }

  // 기타 운동: 처음 보는 종목은 '직접 입력' 종목으로 추가
  if (!sportByName(a.sport)) { S().customSports.push({ name: a.sport, icon: '🏅', met: CUSTOM_SPORT_MET }); Store.save(); }
  const sp = sportByName(a.sport);
  const draft = newOtherDraft(date);
  let distance = '';
  if (sp.dist && rec.distanceKm) distance = sp.dist === 'm' ? Math.round(rec.distanceKm * 1000) : Math.round(rec.distanceKm * 100) / 100;
  Object.assign(draft, {
    sport: sp.name, icon: sp.icon || '🏅', distUnit: sp.dist || '', distance,
    durationMin: Math.max(1, Math.round((rec.durationSec || 0) / 60)), calories: kcal, calManual: kcal !== '', avgHr: hr,
  });
  renderView();
  openOtherForm(draft);
  toast('⌚ 워치 기록을 불러왔어요. 확인 후 저장을 눌러 주세요');
}

/* =====================================================================
 * 3. 파일 해석 (GPX / TCX)
 * ===================================================================== */
const byTag = (root, name) => Array.from(root.getElementsByTagNameNS('*', name));
const firstText = (root, name) => { const el = byTag(root, name)[0]; return el ? el.textContent.trim() : ''; };

// 위치·시간·누적거리 목록으로 1km 구간 기록 계산
function splitsFrom(points) {
  const out = [];
  let lastT = points[0].t;
  for (const p of points) {
    while (p.d >= (out.length + 1) * 1000) { out.push((p.t - lastT) / 1000); lastT = p.t; }
  }
  return out;
}
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

function parseGpx(doc) {
  const pts = byTag(doc, 'trkpt').map((el) => ({
    lat: parseFloat(el.getAttribute('lat')), lon: parseFloat(el.getAttribute('lon')),
    t: Date.parse(firstText(el, 'time')), hr: parseFloat(firstText(el, 'hr')),
  })).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  if (!pts.length) throw new Error('파일에 운동 경로가 없어요');
  let d = 0;
  pts.forEach((p, i) => { if (i) d += haversine([pts[i - 1].lat, pts[i - 1].lon], [p.lat, p.lon]); p.d = d; });
  const timed = pts.filter((p) => Number.isFinite(p.t));
  const hrs = pts.map((p) => p.hr).filter((v) => v > 0);
  const trk = byTag(doc, 'trk')[0] || doc;
  return {
    activity: firstText(trk, 'type') || firstText(trk, 'name'),
    date: timed.length ? ymd(new Date(timed[0].t)) : today(),
    durationSec: timed.length > 1 ? (timed[timed.length - 1].t - timed[0].t) / 1000 : 0,
    distanceKm: d / 1000,
    avgHr: avg(hrs), maxHr: hrs.length ? Math.max(...hrs) : 0,
    route: pts.map((p) => [p.lat, p.lon]),
    splits: timed.length > 1 ? splitsFrom(timed) : [],
  };
}

function parseTcx(doc) {
  const act = byTag(doc, 'Activity')[0];
  if (!act) throw new Error('TCX 파일에 운동 정보가 없어요');
  const laps = byTag(act, 'Lap');
  const sum = (name) => laps.reduce((a, l) => a + (parseFloat(firstText(l, name)) || 0), 0);
  const tps = byTag(act, 'Trackpoint').map((tp) => ({
    t: Date.parse(firstText(tp, 'Time')),
    lat: parseFloat(firstText(tp, 'LatitudeDegrees')), lon: parseFloat(firstText(tp, 'LongitudeDegrees')),
    d: parseFloat(firstText(tp, 'DistanceMeters')),
    hr: parseFloat(firstText(byTag(tp, 'HeartRateBpm')[0] || tp, 'Value')),
  }));
  const geo = tps.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  // 누적거리가 없으면 좌표로 계산
  if (!tps.some((p) => Number.isFinite(p.d)) && geo.length) {
    let d = 0;
    geo.forEach((p, i) => { if (i) d += haversine([geo[i - 1].lat, geo[i - 1].lon], [p.lat, p.lon]); p.d = d; });
  }
  const timed = tps.filter((p) => Number.isFinite(p.t) && Number.isFinite(p.d));
  const hrs = tps.map((p) => p.hr).filter((v) => v > 0);
  const startT = Date.parse(firstText(act, 'Id')) || (timed[0] && timed[0].t) || Date.now();
  const distM = sum('DistanceMeters') || (timed.length ? timed[timed.length - 1].d : 0);
  return {
    activity: act.getAttribute('Sport') || '',
    date: ymd(new Date(startT)),
    durationSec: sum('TotalTimeSeconds') || (timed.length > 1 ? (timed[timed.length - 1].t - timed[0].t) / 1000 : 0),
    distanceKm: distM / 1000,
    kcal: sum('Calories'),
    avgHr: avg(hrs), maxHr: hrs.length ? Math.max(...hrs) : 0,
    route: geo.map((p) => [p.lat, p.lon]),
    splits: timed.length > 1 ? splitsFrom(timed) : [],
  };
}

function parseWorkoutFile(name, text) {
  if (/\.fit$/i.test(name)) throw new Error('.fit 파일은 아직 지원하지 않아요. GPX나 TCX로 내보내 주세요');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('파일을 읽을 수 없어요 (GPX/TCX 파일인지 확인해 주세요)');
  const root = doc.documentElement.localName;
  if (root === 'gpx') return parseGpx(doc);
  if (root === 'TrainingCenterDatabase') return parseTcx(doc);
  throw new Error('GPX 또는 TCX 파일만 가져올 수 있어요');
}

/* =====================================================================
 * 4. 단축어 텍스트 / 주소 해석
 *    형식: fitlog:type=Running&km=5.2&sec=1716&kcal=377&hr=150&date=2026-12-11
 *    값에 단위가 붙어 와도 처리 (예: "5.2 km", "5,200 m", "28:36", "1716 s", "377 kcal")
 * ===================================================================== */
function numIn(v) {
  const m = String(v ?? '').replace(/,(?=\d{3}\b)/g, '').replace(',', '.').match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : NaN;
}
function durationIn(v, unitHint) {
  const s = String(v ?? '').trim();
  if (!s) return NaN;
  if (/^\d+:\d{1,2}(:\d{1,2})?$/.test(s)) return s.split(':').map(Number).reduce((a, x) => a * 60 + x, 0);
  const n = numIn(s);
  if (/시간|hr|hour|\bh\b/i.test(s)) return n * 3600;
  if (/분|min/i.test(s) || unitHint === 'min') return n * 60;
  return n;
}
function dateIn(v) {
  const s = String(v ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/(\d{4})[.\-/년 ]+(\d{1,2})[.\-/월 ]+(\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? ymd(new Date(t)) : '';
}

function parseImportText(text) {
  let s = String(text || '').trim();
  const i = s.search(/fitlog:|[?&]import=/i);
  if (i < 0) return null;
  s = s.slice(i).replace(/^fitlog:/i, '').replace(/^[?&]/, '');
  const q = new URLSearchParams(s.replace(/\s*\n\s*/g, '&')); // 줄바꿈으로 나눠 와도 처리
  const get = (...keys) => { for (const k of keys) if (q.has(k) && q.get(k) !== '') return q.get(k); return ''; };
  let distKm = numIn(get('km', 'distance', 'dist'));
  const distRaw = get('km', 'distance', 'dist');
  if (Number.isFinite(distKm) && /(^|[^k])m\b|미터/i.test(distRaw) && !/km/i.test(distRaw)) distKm /= 1000;
  if (!Number.isFinite(distKm) && q.has('m')) distKm = numIn(q.get('m')) / 1000;
  let sec = q.has('sec') ? durationIn(q.get('sec')) : q.has('min') ? durationIn(q.get('min'), 'min') : durationIn(get('duration', 'time'));
  // 시작/종료 시각으로 시간 계산 (단축어에서 시작·종료일만 넘길 때)
  const st = Date.parse(get('start')), en = Date.parse(get('end'));
  if (!(sec > 0) && Number.isFinite(st) && Number.isFinite(en)) sec = (en - st) / 1000;
  const rec = {
    activity: get('type', 'activity', 'sport'),
    date: dateIn(get('date', 'start')) || today(),
    durationSec: sec > 0 ? sec : 0,
    distanceKm: distKm > 0 ? distKm : 0,
    kcal: numIn(get('kcal', 'calories', 'energy')) || 0,
    avgHr: numIn(get('hr', 'avghr', 'heartrate')) || 0,
  };
  if (!rec.durationSec && !rec.distanceKm) throw new Error('운동 시간이나 거리가 들어 있지 않아요');
  return rec;
}

/* =====================================================================
 * 5. 화면: 워치 기록 가져오기 시트
 * ===================================================================== */
let pasteDraft = '';
function openWatchImport() {
  pasteDraft = '';
  openSheet('watch', () => `${sheetHead('⌚ 워치 기록 가져오기')}
    <div class="card">
      <h3>📁 운동 파일 가져오기</h3>
      <p class="small muted" style="margin-top:0"><b>갤럭시워치</b>: 삼성헬스 → 운동 기록 열기 → 오른쪽 위 ⋮ → <b>GPX 파일로 내보내기</b> → 저장한 파일 선택<br>
      Strava·가민 등에서 내보낸 <b>.gpx / .tcx</b> 파일도 돼요.</p>
      <button class="btn primary block" data-act="watch-file">파일 선택</button>
      <input type="file" id="watch-file" accept=".gpx,.tcx,application/gpx+xml,application/xml,text/xml" class="hidden" data-change="watch-file">
    </div>
    <div class="card">
      <h3>📋 단축어 기록 붙여넣기</h3>
      <p class="small muted" style="margin-top:0"><b>애플워치</b>: 아이폰 '단축어'에서 <b>핏로그 워치 기록</b> 단축어를 실행하면 기록이 복사돼요. 아래 버튼을 누르세요.</p>
      <button class="btn primary block" data-act="watch-paste">📋 복사한 기록 붙여넣기</button>
      <details style="margin-top:10px"><summary class="small muted">버튼이 안 되면 직접 붙여넣기</summary>
        <textarea rows="3" data-input="watch-text" placeholder="fitlog:type=Running&km=5.2&sec=1716&kcal=377" style="margin-top:8px"></textarea>
        <button class="btn block" data-act="watch-text-go" style="margin-top:8px">가져오기</button>
      </details>
      <button class="btn ghost block small" data-act="watch-guide" style="margin-top:6px">단축어 만드는 방법 보기</button>
    </div>`);
}
ACT['watch-open'] = () => openWatchImport();
ACT['watch-file'] = () => $('#watch-file').click();
INPUT['watch-file'] = async (el) => {
  const f = el.files[0];
  el.value = '';
  if (!f) return;
  try { openImported(parseWorkoutFile(f.name, await f.text())); } catch (e) { alert(e.message); }
};
function importFromText(text) {
  try {
    const rec = parseImportText(text);
    if (!rec) return alert('핏로그 워치 기록이 아니에요.\n단축어를 실행한 뒤 다시 시도해 주세요.');
    openImported(rec);
  } catch (e) { alert(e.message); }
}
ACT['watch-paste'] = async () => {
  try { importFromText(await navigator.clipboard.readText()); } catch (e) { toast('붙여넣기 권한이 없어요. 아래 "직접 붙여넣기"를 이용해 주세요'); }
};
INPUT['watch-text'] = (el) => { pasteDraft = el.value; };
ACT['watch-text-go'] = () => importFromText(pasteDraft);
ACT['watch-guide'] = () => openSheet('watch-guide', () => `${sheetHead('애플워치 단축어 만들기')}
  <ol class="guide">
    <li>아이폰 <b>단축어</b> 앱 → 오른쪽 위 <b>+</b></li>
    <li><b>건강 샘플 찾기</b> 동작 추가 → 유형: <b>체능 훈련(운동)</b>, 정렬: <b>시작일 최신순</b>, 제한: <b>1개</b></li>
    <li><b>텍스트</b> 동작 추가 후 아래처럼 입력 (파란 변수는 '건강 샘플'에서 골라 넣기)<br>
      <code>fitlog:type=[운동 유형]&amp;km=[거리]&amp;sec=[지속 시간]&amp;kcal=[활동 에너지]&amp;date=[시작일]</code></li>
    <li><b>클립보드에 복사</b> 동작 추가</li>
    <li>이름을 <b>핏로그 워치 기록</b>으로 저장</li>
    <li>운동이 끝나면 단축어 실행 → 핏로그 → ⌚ 워치 기록 가져오기 → <b>붙여넣기</b></li>
  </ol>
  <p class="small muted">iOS 버전에 따라 동작 이름이 조금 다를 수 있어요. 막히면 화면을 캡처해서 물어보세요.<br>
  자동화 탭에서 <b>Apple Watch 운동 → 종료 시</b>로 이 단축어를 실행하게 하면 더 편해요.</p>`);

/* =====================================================================
 * 6. 주소로 들어온 기록 처리 (?import=… 또는 #fitlog:…)
 * ===================================================================== */
(() => {
  const raw = location.search.includes('import=') ? location.search : decodeURIComponent(location.hash.replace(/^#/, ''));
  if (!/import=|fitlog:/i.test(raw)) return;
  history.replaceState(null, '', location.pathname); // 새로고침 시 중복 저장 방지
  setTimeout(() => importFromText(raw), 0);
})();
