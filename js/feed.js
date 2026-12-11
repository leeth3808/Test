/* 모임 피드: 닉네임 + 모임 코드로 참여, 운동 기록·근황 공유, 응원·댓글 (Firebase Firestore) */
'use strict';

/* =====================================================================
 * 1. 서버 연결 (Firebase). 테스트에서는 window.FEED_BACKEND_OVERRIDE 로 대체 가능
 * ===================================================================== */
const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 0/O, 1/I 제외

function makeFirebaseBackend(config) {
  let fs, db, uid;
  const grp = (code) => fs.doc(db, 'groups', code);
  const sub = (code, ...path) => fs.collection(db, 'groups', code, ...path);
  const rows = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
  const ms = (t) => (t && t.toMillis ? t.toMillis() : Date.now());

  return {
    async init() {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(FIREBASE_SDK + 'firebase-app.js'),
        import(FIREBASE_SDK + 'firebase-auth.js'),
        import(FIREBASE_SDK + 'firebase-firestore.js'),
      ]);
      fs = fsMod;
      const app = appMod.initializeApp(config);
      const auth = authMod.getAuth(app);
      await auth.authStateReady();
      uid = (auth.currentUser || (await authMod.signInAnonymously(auth)).user).uid;
      db = fs.getFirestore(app);
      return uid;
    },
    async getGroup(code) {
      const s = await fs.getDoc(grp(code));
      return s.exists() ? s.data() : null;
    },
    async createGroup(code, name) {
      await fs.setDoc(grp(code), { name, createdBy: uid, createdAt: fs.serverTimestamp() });
    },
    async setMember(code, data) {
      await fs.setDoc(fs.doc(db, 'groups', code, 'members', uid), data, { merge: true });
    },
    async leave(code) { await fs.deleteDoc(fs.doc(db, 'groups', code, 'members', uid)); },
    watchMembers(code, cb, onErr) {
      return fs.onSnapshot(sub(code, 'members'), (s) => cb(rows(s)), onErr);
    },
    watchPosts(code, cb, onErr) {
      const q = fs.query(sub(code, 'posts'), fs.orderBy('createdAt', 'desc'), fs.limit(50));
      return fs.onSnapshot(q, (s) => cb(rows(s).map((p) => ({ ...p, createdAt: ms(p.createdAt) }))), onErr);
    },
    async addPost(code, post) {
      await fs.addDoc(sub(code, 'posts'), { ...post, uid, likes: [], commentCount: 0, createdAt: fs.serverTimestamp() });
    },
    async deletePost(code, id) { await fs.deleteDoc(fs.doc(db, 'groups', code, 'posts', id)); },
    async setLike(code, id, on) {
      await fs.updateDoc(fs.doc(db, 'groups', code, 'posts', id), { likes: on ? fs.arrayUnion(uid) : fs.arrayRemove(uid) });
    },
    watchComments(code, postId, cb, onErr) {
      const q = fs.query(sub(code, 'posts', postId, 'comments'), fs.orderBy('createdAt', 'asc'), fs.limit(100));
      return fs.onSnapshot(q, (s) => cb(rows(s).map((c) => ({ ...c, createdAt: ms(c.createdAt) }))), onErr);
    },
    async addComment(code, postId, comment) {
      const b = fs.writeBatch(db);
      b.set(fs.doc(sub(code, 'posts', postId, 'comments')), { ...comment, uid, createdAt: fs.serverTimestamp() });
      b.update(fs.doc(db, 'groups', code, 'posts', postId), { commentCount: fs.increment(1) });
      await b.commit();
    },
    async deleteComment(code, postId, id) {
      const b = fs.writeBatch(db);
      b.delete(fs.doc(db, 'groups', code, 'posts', postId, 'comments', id));
      b.update(fs.doc(db, 'groups', code, 'posts', postId), { commentCount: fs.increment(-1) });
      await b.commit();
    },
  };
}

const feedBackend = () => window.FEED_BACKEND_OVERRIDE || (FIREBASE_CONFIG ? makeFirebaseBackend(FIREBASE_CONFIG) : null);

/* =====================================================================
 * 2. 피드 상태
 * ===================================================================== */
const feed = {
  api: null, status: 'idle', err: '', uid: null, code: null,
  members: [], posts: [], unsub: [],
  comments: [], commentPost: null, commentDraft: '', unsubComments: null,
  composer: null,
};
const myFeed = () => S().settings.feed || null; // {code, nickname, groupName}

function feedError(e) {
  console.error(e);
  const msg = String(e && (e.code || e.message) || e);
  if (/permission/i.test(msg)) return '모임에 참여한 사람만 볼 수 있어요. 모임 코드를 다시 확인해 주세요.';
  if (/network|unavailable|offline|Failed to fetch/i.test(msg)) return '인터넷 연결을 확인해 주세요.';
  if (/admin-restricted|operation-not-allowed/i.test(msg)) return '서버에서 익명 로그인이 꺼져 있어요. (README의 서버 만들기 3단계 확인)';
  return '서버와 연결하지 못했어요. 잠시 후 다시 시도해 주세요.';
}

function feedStop() {
  feed.unsub.forEach((u) => { try { u(); } catch (e) { /* 이미 해제됨 */ } });
  feed.unsub = [];
  if (feed.unsubComments) { feed.unsubComments(); feed.unsubComments = null; }
  Object.assign(feed, { status: 'idle', members: [], posts: [], code: null });
}

async function feedApi() {
  if (!feed.api) {
    const api = feedBackend();
    if (!api) throw new Error('not-configured');
    feed.uid = await api.init();
    feed.api = api;
  }
  return feed.api;
}

// 참여한 모임의 멤버·글을 실시간 구독
async function feedConnect() {
  const me = myFeed();
  if (!me || feed.status === 'loading' || (feed.status === 'ready' && feed.code === me.code)) return;
  feedStop();
  feed.status = 'loading';
  try {
    const api = await feedApi();
    // 닉네임 갱신 겸 참여 확인 (다른 기기에서 나갔거나 규칙상 필요)
    await api.setMember(me.code, { nickname: me.nickname });
    feed.code = me.code;
    const onErr = (e) => { feed.status = 'error'; feed.err = feedError(e); feedRefresh(); };
    feed.unsub.push(api.watchMembers(me.code, (m) => { feed.members = m; feedRefresh(); }, onErr));
    feed.unsub.push(api.watchPosts(me.code, (p) => { feed.posts = p; feed.status = 'ready'; feedRefresh(); }, onErr));
  } catch (e) {
    feed.status = 'error';
    feed.err = feedError(e);
  }
  feedRefresh();
}
const feedRefresh = () => {
  if (ui.tab === 'feed') renderView();
  if (feed.commentPost) refreshSheet('comments');
};

/* =====================================================================
 * 3. 피드 화면
 * ===================================================================== */
function timeAgo(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  const d = new Date(t);
  if (ymd(d) === addDays(today(), -1)) return '어제';
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}
function avatar(name, uid) {
  let h = 0;
  for (const c of String(uid || name)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<div class="avatar" style="background:hsl(${h} 55% 52%)">${esc(String(name || '?').slice(0, 1))}</div>`;
}

function viewFeed() {
  if (!feedBackend()) {
    return `<div class="card">
      <h3>📣 모임 피드 준비 중</h3>
      <p class="small muted" style="margin:0">모임 사람들끼리 운동 기록과 근황을 나누는 기능이에요.
      피드용 서버가 아직 연결되지 않았어요. 서버를 한 번 만들면 모임원 모두 바로 쓸 수 있어요.</p>
    </div>`;
  }
  const me = myFeed();
  if (!me) return viewFeedJoin();
  if (feed.status === 'idle') setTimeout(feedConnect, 0);
  if (feed.status === 'error') {
    return `<div class="card empty">${esc(feed.err)}<br><br><button class="btn" data-act="feed-retry">다시 시도</button></div>`;
  }
  if (feed.status !== 'ready') return '<div class="card empty">피드를 불러오는 중…</div>';

  const done = feed.members.filter((m) => m.lastWorkoutDate === today());
  const members = feed.members.slice().sort((a, b) => (b.lastWorkoutDate === today()) - (a.lastWorkoutDate === today()) || String(a.nickname).localeCompare(b.nickname));
  return `
    <div class="card">
      <div class="row between">
        <div><b>${esc(me.groupName || '우리 모임')}</b> <span class="muted small">멤버 ${feed.members.length}명</span></div>
        <button class="btn sm" data-act="feed-invite">🔗 초대 · ${esc(me.code)}</button>
      </div>
      <div class="section-title" style="margin:12px 0 6px">오늘 운동 인증 ${done.length}/${feed.members.length}</div>
      <div class="chips-scroll" style="padding:0">${members.map((m) => `<span class="chip ${m.lastWorkoutDate === today() ? 'run' : ''}">${m.lastWorkoutDate === today() ? '✅' : '⬜'} ${esc(m.nickname)}${m.id === feed.uid ? ' (나)' : ''}</span>`).join('')}</div>
    </div>
    <button class="btn primary block" data-act="feed-compose" style="margin-bottom:12px">✏️ 운동 인증 · 근황 올리기</button>
    ${feed.posts.map(postCard).join('') || '<div class="card empty">아직 올라온 글이 없어요. 첫 글을 올려 보세요!</div>'}`;
}

function viewFeedJoin() {
  return `
    <div class="card">
      <h3>👋 모임에 참여하기</h3>
      <p class="small muted" style="margin-top:0">모임장이 알려준 6자리 코드를 입력하세요.</p>
      <label class="field"><span>모임 코드</span><input type="text" id="join-code" maxlength="6" placeholder="예: K7MX2P" style="text-transform:uppercase;letter-spacing:2px"></label>
      <label class="field"><span>내 닉네임</span><input type="text" id="join-nick" maxlength="20" placeholder="모임에서 보일 이름"></label>
      <button class="btn primary block" data-act="feed-join">참여하기</button>
    </div>
    <div class="card">
      <h3>✨ 새 모임 만들기</h3>
      <label class="field"><span>모임 이름</span><input type="text" id="new-group" maxlength="40" placeholder="예: 새벽 러닝크루"></label>
      <label class="field"><span>내 닉네임</span><input type="text" id="new-nick" maxlength="20" placeholder="모임에서 보일 이름"></label>
      <button class="btn block" data-act="feed-create">모임 만들고 코드 받기</button>
    </div>
    <p class="muted small" style="text-align:center">내 기록은 '공유'를 누른 것만 모임에 올라가요.</p>`;
}

// 운동 요약 카드 (피드 글에 첨부되는 형태)
function workoutMini(wk) {
  if (!wk) return '';
  const color = { weight: 'weight', run: 'run', other: 'other' }[wk.type] || '';
  return `<div class="post-workout ${color}">
    <div class="row between"><b>${esc(wk.title)}</b><span class="chip ${color}">${esc(wk.label)}</span></div>
    <div class="small" style="margin-top:4px">${esc(wk.headline)}</div>
    ${wk.lines && wk.lines.length ? `<ul>${wk.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
  </div>`;
}

function postCard(p) {
  const mine = p.uid === feed.uid;
  const likes = Array.isArray(p.likes) ? p.likes : [];
  const liked = likes.includes(feed.uid);
  const photo = typeof p.photo === 'string' && p.photo.startsWith('data:image/') ? p.photo : '';
  return `<div class="card post">
    <div class="row">
      ${avatar(p.nickname, p.uid)}
      <div class="grow"><b>${esc(p.nickname)}</b>${p.mood ? ` <span>${esc(p.mood)}</span>` : ''}<div class="muted small">${timeAgo(p.createdAt)}${p.workout && p.workout.date && p.workout.date !== ymd(new Date(p.createdAt)) ? ` · ${esc(dateLabel(p.workout.date))} 운동` : ''}</div></div>
      ${mine ? `<button class="icon-btn" data-act="feed-del" data-id="${esc(p.id)}" aria-label="삭제">🗑</button>` : ''}
    </div>
    ${p.text ? `<div class="post-text">${esc(p.text)}</div>` : ''}
    ${workoutMini(p.workout)}
    ${photo ? `<img class="post-photo" src="${esc(photo)}" alt="첨부 사진" loading="lazy">` : ''}
    <div class="post-actions">
      <button class="${liked ? 'on' : ''}" data-act="feed-like" data-id="${esc(p.id)}">💪 응원 ${likes.length || ''}</button>
      <button data-act="feed-comments" data-id="${esc(p.id)}">💬 댓글 ${p.commentCount || ''}</button>
    </div>
  </div>`;
}

/* ---------- 모임 만들기 / 참여 / 나가기 ---------- */
const cleanNick = (v) => String(v || '').trim().slice(0, 20);

ACT['feed-join'] = async (el) => {
  const code = $('#join-code').value.trim().toUpperCase();
  const nickname = cleanNick($('#join-nick').value);
  if (!/^[A-Z0-9]{6}$/.test(code)) return toast('6자리 모임 코드를 입력해 주세요');
  if (!nickname) return toast('닉네임을 입력해 주세요');
  el.disabled = true;
  try {
    const api = await feedApi();
    const g = await api.getGroup(code);
    if (!g) { el.disabled = false; return toast('없는 모임 코드예요. 다시 확인해 주세요'); }
    await api.setMember(code, { nickname, joinedAt: Date.now(), lastWorkoutDate: '' });
    S().settings.feed = { code, nickname, groupName: g.name };
    Store.save(); feedStop(); renderView();
    toast(`'${g.name}' 모임에 참여했어요!`);
  } catch (e) { el.disabled = false; toast(feedError(e)); }
};

ACT['feed-create'] = async (el) => {
  const name = String($('#new-group').value || '').trim().slice(0, 40);
  const nickname = cleanNick($('#new-nick').value);
  if (!name) return toast('모임 이름을 입력해 주세요');
  if (!nickname) return toast('닉네임을 입력해 주세요');
  el.disabled = true;
  try {
    const api = await feedApi();
    let code;
    for (let i = 0; i < 5; i++) { // 겹치지 않는 코드 찾기
      code = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
      if (!(await api.getGroup(code))) break;
    }
    await api.createGroup(code, name);
    await api.setMember(code, { nickname, joinedAt: Date.now(), lastWorkoutDate: '' });
    S().settings.feed = { code, nickname, groupName: name };
    Store.save(); feedStop(); renderView();
    alert(`모임을 만들었어요!\n\n모임 코드: ${code}\n\n이 코드를 모임 사람들에게 알려 주세요. (피드 위쪽 '초대' 버튼으로 언제든 다시 볼 수 있어요)`);
  } catch (e) { el.disabled = false; toast(feedError(e)); }
};

ACT['feed-retry'] = () => { feedStop(); renderView(); };

ACT['feed-invite'] = async () => {
  const me = myFeed();
  const url = location.origin + location.pathname;
  const text = `핏로그 '${me.groupName}' 모임에 들어와요!\n1) ${url} 접속\n2) 피드 탭 → 모임 코드 ${me.code} 입력`;
  try {
    if (navigator.share) await navigator.share({ title: '핏로그 모임 초대', text });
    else { await navigator.clipboard.writeText(text); toast('초대 메시지를 복사했어요. 카톡에 붙여 넣으세요'); }
  } catch (e) { if (e && e.name !== 'AbortError') prompt('아래 내용을 복사해서 보내 주세요', text); }
};

async function feedLeave() {
  const me = myFeed();
  if (!me || !confirm(`'${me.groupName}' 모임에서 나갈까요?\n(내가 올린 글은 남아 있어요)`)) return;
  try { await (await feedApi()).leave(me.code); } catch (e) { /* 오프라인이어도 기기에서는 나감 */ }
  feedStop();
  delete S().settings.feed;
  Store.save(); renderView(); toast('모임에서 나왔어요');
}
ACT['feed-leave'] = feedLeave;

ACT['feed-nick'] = async () => {
  const me = myFeed();
  const v = cleanNick(prompt('새 닉네임', me.nickname));
  if (!v || v === me.nickname) return;
  me.nickname = v; Store.save();
  try { await (await feedApi()).setMember(me.code, { nickname: v }); toast('닉네임을 바꿨어요'); } catch (e) { toast(feedError(e)); }
  renderView();
};

/* ---------- 응원 / 삭제 ---------- */
ACT['feed-like'] = async (el) => {
  const p = feed.posts.find((x) => x.id === el.dataset.id);
  if (!p) return;
  const on = !(p.likes || []).includes(feed.uid);
  try { await feed.api.setLike(feed.code, p.id, on); } catch (e) { toast(feedError(e)); }
};
ACT['feed-del'] = async (el) => {
  if (!confirm('이 글을 삭제할까요?')) return;
  try { await feed.api.deletePost(feed.code, el.dataset.id); toast('삭제했어요'); } catch (e) { toast(feedError(e)); }
};

/* =====================================================================
 * 4. 글쓰기 (운동 기록 첨부 + 기분 + 글 + 사진 1장)
 * ===================================================================== */
const MOODS = ['💪', '🔥', '😀', '🥵', '😴', '🤕'];

// 피드에 올릴 운동 요약 만들기 (개인 기록 전체가 아니라 요약만 공유)
function workoutShareSummary(w) {
  if (w.type === 'run') {
    return { type: 'run', label: '러닝', date: w.date, title: w.title || '러닝',
      headline: `${fmtNum(w.distanceKm, 2)}km · ${fmtDur(w.durationSec)} · ${fmtPace(w.durationSec / w.distanceKm)}/km · ${fmtNum(w.calories)}kcal${w.avgHr ? ` · ❤️ ${w.avgHr}` : ''}`, lines: [] };
  }
  if (w.type === 'other') {
    return { type: 'other', label: '기타 운동', date: w.date, title: `${w.icon || '🏅'} ${w.sport}`,
      headline: `${fmtMin(w.durationMin)} · ${INTENSITY[w.intensity] || '보통'}${w.distance ? ` · ${fmtNum(w.distance, 2)}${w.distUnit || ''}` : ''} · ${fmtNum(w.calories)}kcal`, lines: [] };
  }
  const sum = weightSummary(w);
  const lines = w.exercises.map((e) => {
    const ds = doneSets(e);
    if (!ds.length) return null;
    if (isCardio(e.exId)) return `${exById(e.exId).name} ${fmtMin(ds.reduce((a, s) => a + Number(s.r), 0))}`;
    const top = ds.reduce((a, s) => (e1rm(+s.w, +s.r) > e1rm(+a.w, +a.r) ? s : a), ds[0]);
    return `${exById(e.exId).name} ${ds.length}세트 · 최고 ${fmtNum(top.w, 1)}kg×${top.r}`;
  }).filter(Boolean).slice(0, 6);
  return { type: 'weight', label: '웨이트', date: w.date, title: w.title || '웨이트',
    headline: `${sum.exercises}종목 · ${sum.sets}세트 · 볼륨 ${fmtNum(sum.volume)}kg${w.durationMin ? ` · ${w.durationMin}분` : ''}`, lines };
}

function openComposer(workoutId) {
  if (!myFeed()) { ui.tab = 'feed'; renderView(); return toast('먼저 피드 탭에서 모임에 참여해 주세요'); }
  feed.composer = { workoutId: workoutId || null, mood: '', text: '', photo: '' };
  openSheet('compose', renderComposer);
}
function renderComposer() {
  const c = feed.composer;
  const since = addDays(today(), -13);
  const recent = S().workouts.filter((w) => w.date >= since && (w.type !== 'weight' || weightSummary(w).sets))
    .sort((a, b) => orderKey(b).localeCompare(orderKey(a))).slice(0, 12);
  const pick = (w) => {
    const s = workoutShareSummary(w);
    return `<button class="pick-workout ${c.workoutId === w.id ? 'on' : ''}" data-act="compose-wk" data-id="${w.id}">
      <span class="chip ${s.type}">${s.label}</span> <b>${esc(s.title)}</b> <span class="muted small">${dateLabel(w.date)}</span>
      <div class="muted small">${esc(s.headline)}</div></button>`;
  };
  return `${sheetHead('피드에 올리기', undefined, `<button class="btn primary sm" data-act="compose-post" ${c.text.trim() || c.workoutId || c.photo ? '' : 'disabled'}>올리기</button>`)}
    <div class="section-title" style="margin-top:0">오늘 기분</div>
    <div class="row wrap">${MOODS.map((m) => `<button class="mood-btn ${c.mood === m ? 'on' : ''}" data-act="compose-mood" data-v="${m}">${m}</button>`).join('')}</div>
    <div class="section-title">한마디</div>
    <textarea rows="3" maxlength="1000" data-input="compose-text" placeholder="오늘 운동 어땠나요? 근황도 좋아요">${esc(c.text)}</textarea>
    <div class="section-title">운동 기록 첨부 (최근 2주)</div>
    ${recent.map(pick).join('') || '<div class="muted small">최근 2주 기록이 없어요. 근황만 올려도 돼요!</div>'}
    <div class="section-title">사진 (선택)</div>
    ${c.photo ? `<div style="position:relative"><img class="post-photo" src="${c.photo}" alt="첨부 사진 미리보기"><button class="btn sm" data-act="compose-photo-del" style="position:absolute;top:8px;right:8px">삭제</button></div>`
      : `<button class="btn block" data-act="compose-photo">📷 사진 추가</button>`}
    <input type="file" id="compose-file" accept="image/*" class="hidden" data-change="compose-file">
    <p class="muted small">공유한 글은 모임 멤버만 볼 수 있어요. 운동 기록은 요약만 올라가요.</p>`;
}
const composeBtnState = () => {
  const c = feed.composer; const b = $('[data-act="compose-post"]');
  if (b) b.disabled = !(c.text.trim() || c.workoutId || c.photo);
};
INPUT['compose-text'] = (el) => { feed.composer.text = el.value; composeBtnState(); };
ACT['compose-mood'] = (el) => { const c = feed.composer; c.mood = c.mood === el.dataset.v ? '' : el.dataset.v; refreshSheet('compose'); };
ACT['compose-wk'] = (el) => { const c = feed.composer; c.workoutId = c.workoutId === el.dataset.id ? null : el.dataset.id; refreshSheet('compose'); };
ACT['compose-photo'] = () => $('#compose-file').click();
ACT['compose-photo-del'] = () => { feed.composer.photo = ''; refreshSheet('compose'); };
INPUT['compose-file'] = async (el) => {
  const f = el.files[0];
  el.value = '';
  if (!f) return;
  try { feed.composer.photo = await compressImage(f); refreshSheet('compose'); } catch (e) { toast('사진을 불러오지 못했어요'); }
};

// 서버 용량을 아끼기 위해 사진을 긴 변 900px JPEG로 줄임 (문서 1개 최대 1MB 제한 대응)
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const k = Math.min(1, 900 / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      let q = 0.72, data = cv.toDataURL('image/jpeg', q);
      while (data.length > 600000 && q > 0.3) { q -= 0.12; data = cv.toDataURL('image/jpeg', q); }
      resolve(data);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image')); };
    img.src = url;
  });
}

ACT['compose-post'] = async (el) => {
  const c = feed.composer; const me = myFeed();
  const w = c.workoutId ? getWorkout(c.workoutId) : null;
  el.disabled = true;
  try {
    const api = await feedApi();
    await api.addPost(me.code, {
      nickname: me.nickname, mood: c.mood, text: c.text.trim().slice(0, 1000), photo: c.photo,
      workout: w ? workoutShareSummary(w) : null,
    });
    // 오늘 운동을 공유하면 '오늘 운동 인증'에 체크
    if (w && w.date === today()) await api.setMember(me.code, { lastWorkoutDate: today() });
    closeSheet('compose');
    if (feed.status !== 'ready') feedStop();
    ui.tab = 'feed'; renderView(); window.scrollTo(0, 0);
    toast('피드에 올렸어요!');
  } catch (e) { el.disabled = false; toast(feedError(e)); }
};
ACT['feed-compose'] = () => openComposer();
ACT['feed-share-workout'] = (el) => {
  // 편집 중인 시트를 닫고(저장은 이미 자동/저장 버튼으로 됨) 공유 창 열기
  const id = el.dataset.id;
  sheets.slice().reverse().forEach((s) => closeSheet(s.key));
  openComposer(id);
};

/* =====================================================================
 * 5. 댓글
 * ===================================================================== */
ACT['feed-comments'] = (el) => {
  feed.commentPost = el.dataset.id;
  feed.comments = []; feed.commentDraft = '';
  if (feed.unsubComments) feed.unsubComments();
  feed.unsubComments = feed.api.watchComments(feed.code, feed.commentPost,
    (list) => { feed.comments = list; refreshSheet('comments'); },
    (e) => toast(feedError(e)));
  openSheet('comments', renderComments, {
    onClose: () => { if (feed.unsubComments) feed.unsubComments(); feed.unsubComments = null; feed.commentPost = null; },
  });
};
function renderComments() {
  const p = feed.posts.find((x) => x.id === feed.commentPost);
  if (!p) return `${sheetHead('댓글')}<div class="empty">삭제된 글이에요</div>`;
  return `${sheetHead('댓글')}
    <div class="muted small" style="margin-bottom:8px">${esc(p.nickname)}님의 글 · ${timeAgo(p.createdAt)}</div>
    ${feed.comments.map((c) => `<div class="row comment" style="align-items:flex-start">
      ${avatar(c.nickname, c.uid)}
      <div class="grow"><b class="small">${esc(c.nickname)}</b> <span class="muted small">${timeAgo(c.createdAt)}</span><div>${esc(c.text)}</div></div>
      ${c.uid === feed.uid ? `<button class="icon-btn" data-act="comment-del" data-id="${esc(c.id)}" aria-label="댓글 삭제">✕</button>` : ''}
    </div>`).join('') || '<div class="empty small">첫 댓글로 응원해 주세요!</div>'}
    <div class="row" style="margin-top:12px">
      <input type="text" maxlength="500" placeholder="댓글 달기" value="${esc(feed.commentDraft)}" data-input="comment-text" class="grow">
      <button class="btn primary" data-act="comment-send">등록</button>
    </div>`;
}
INPUT['comment-text'] = (el) => { feed.commentDraft = el.value; };
ACT['comment-send'] = async (el) => {
  const text = feed.commentDraft.trim().slice(0, 500);
  if (!text) return;
  el.disabled = true;
  try {
    await feed.api.addComment(feed.code, feed.commentPost, { nickname: myFeed().nickname, text });
    feed.commentDraft = ''; refreshSheet('comments');
  } catch (e) { el.disabled = false; toast(feedError(e)); }
};
ACT['comment-del'] = async (el) => {
  if (!confirm('댓글을 삭제할까요?')) return;
  try { await feed.api.deleteComment(feed.code, feed.commentPost, el.dataset.id); } catch (e) { toast(feedError(e)); }
};

// 모임 정보 (설정 화면용)
function feedSettingsCard() {
  const me = myFeed();
  if (!feedBackend()) return '<div class="muted small">피드 서버가 연결되지 않았어요</div>';
  if (!me) return `<div class="row between small"><span>참여한 모임 없음</span><button class="btn sm" data-act="go-feed">피드로 이동</button></div>`;
  return `<div class="row between small" style="padding:4px 0"><span>모임</span><b>${esc(me.groupName)} (${esc(me.code)})</b></div>
    <div class="row between small" style="padding:4px 0"><span>닉네임</span><span><b>${esc(me.nickname)}</b> <button class="btn sm" data-act="feed-nick">변경</button></span></div>
    <button class="btn danger block" data-act="feed-leave" style="margin-top:8px">모임 나가기</button>`;
}
ACT['go-feed'] = () => { ui.tab = 'feed'; renderView(); };
