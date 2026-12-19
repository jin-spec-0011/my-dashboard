/**
 * Firebase Realtime Database 보안 규칙 테스트 (에뮬레이터 전용)
 * 실행: firebase emulators:exec --only database "node firebase-tests/rules.test.mjs"
 * - 모든 가족 데이터는 "로그인 + members/{uid} 등록자"만 읽기·쓰기 가능
 * - 앱(Google 로그인)과 iOS 단축어(refresh token → id_token, ?auth=)는 가족 계정으로 요청
 * - 에뮬레이터는 서명 없는 JWT(alg: none)를 ID 토큰으로 받아들임
 * - 하나라도 실패하면 exit 1 → 워크플로가 배포하지 않음
 */
const HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST || '127.0.0.1:9000';
const NS = 'gogo-manager-f0a68-default-rtdb';
const PROJECT = 'gogo-manager-f0a68';

const UID = {
  jinse: 'uid_jinse_test',
  jihye: 'uid_jihye_test',
  stranger: 'uid_stranger_test',
  frameXs: 'uid_frame_xs_test',
  frameIpad: 'uid_frame_ipad_test',
  stranger2: 'uid_stranger2_test'
};

const FID = 'fam_t2hoijplai';
const F = (sub) => `/frame/${FID}/${sub}`;

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

/* 에뮬레이터 전용 서명 없는 ID 토큰 */
function idToken(uid) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'none', typ: 'JWT' };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    auth_time: now,
    user_id: uid,
    sub: uid,
    iat: now,
    exp: now + 3600,
    firebase: { identities: {}, sign_in_provider: 'google.com' }
  };
  return `${b64url(header)}.${b64url(payload)}.`;
}

/* as: 'owner'(관리자) | 'anon'(비로그인) | 'jinse' | 'jihye' | 'stranger'(로그인했지만 미등록) */
const url = (path, as) => {
  const base = `http://${HOST}/${path.replace(/^\/+/, '')}.json?ns=${NS}`;
  return UID[as] ? `${base}&auth=${encodeURIComponent(idToken(UID[as]))}` : base;
};

async function req(method, path, body, as = 'anon') {
  const headers = { 'Content-Type': 'application/json' };
  if (as === 'owner') headers.Authorization = 'Bearer owner';
  const res = await fetch(url(path, as), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  await res.text();
  return res.status;
}

const results = [];
async function expect(name, method, path, body, allowed, as = 'jinse') {
  let status = 0;
  try {
    status = await req(method, path, body, as);
  } catch (e) {
    status = -1;
  }
  const ok = allowed ? status === 200 : (status === 401 || status === 403);
  results.push({ ok, name: `${name} <${as}>`, status, want: allowed ? 'ALLOW' : 'DENY' });
}

const parking = (id, extra = {}) => Object.assign({
  id, car: 'X1', floor: 'B1', slot: '18A', text: 'X1 - B1-18A', author: '진세', time: '10월 28일 21:00', type: '지하 주차장'
}, extra);

/* 🔧 차량 관리 페이로드 (js/mileage.js · iOS 단축어 규격) */
const trip = (id, extra = {}) => Object.assign({
  id, startId: id - 3000, car: 'X1', from: { lat: 36.63, lng: 127.43 }, to: { lat: 36.70, lng: 127.38 },
  distance_km: 18.4, route_min: 25, elapsed_min: 28, flag: 'ok', source: 'kakao_est', author: '진세', time: '11월 13일 10:00'
}, extra);
const odo = (id, car, km) => ({ id, car, odometer_km: km, author: '진세', time: '11월 13일 10:00' });
const rule = (extra = {}) => Object.assign({
  name: '타이어 위치 교환', interval_km: 10000, interval_months: 12, warn_km: 1000, warn_days: 30, enabled: true, base_km: 0, base_date: '', order: 2, custom: false
}, extra);
const mlog = (id, extra = {}) => Object.assign({
  id, car: 'X1', itemKey: 'tire_rotation', done_km: 12000, done_date: '2026-11-13', memo: '', author: '진세', time: '11월 13일 10:00'
}, extra);

async function main() {
  /* 기존 데이터 시드 (관리자 권한) */
  await req('PUT', '/', {
    parking_logs: { 0: parking(1761600000000), 20261028015500: parking(20261028015500) },
    family_todos: [{ id: 1, text: '우유', completed: false }],
    family_schedules: [{ id: 2, title: '휴가', date: '2026-11-07', author: '진세' }],
    private_schedules: { jinse: [{ id: 3, title: '비밀', date: '2026-10-30' }] },
    calendar_data: { 'calendar_goal_2026-10': '건강한 10월' },
    auth_pins: { jinse: 'a'.repeat(64) },
    legacy_unknown: { x: 1 },
    members: { [UID.jinse]: 'jinse', [UID.jihye]: 'jihye' },
    frame: {
      [FID]: {
        viewers: {
          [UID.frameXs]: { deviceId: 'dev_xs000001', approvedAt: 1, approvedBy: '진세' },
          [UID.frameIpad]: { deviceId: 'dev_ipad0001', approvedAt: 1, approvedBy: '진세' }
        }
      }
    },
    push_config: { vapidPublic: 'BPUBLICKEYTEST' },
    push_config_private: { vapidPrivate: 'SECRET' }
  }, 'owner');

  /* ── 허용되어야 하는 동작 (앱 / 단축어) ── */
  await expect('주차 목록 읽기', 'GET', '/parking_logs', undefined, true);
  await expect('단축어 PUT /parking_logs/{14자리id}', 'PUT', '/parking_logs/20261028210000', parking(20261028210000), true);
  await expect('단축어 POST /parking_logs', 'POST', '/parking_logs', parking(20261028210500), true);
  await expect('앱 트랜잭션: 주차 전체 키드 객체 저장', 'PUT', '/parking_logs', { 20261028211000: parking(20261028211000, { photoBase64: 'data:image/jpeg;base64,' + 'A'.repeat(120000) }) }, true);
  await expect('장보기 배열 저장', 'PUT', '/family_todos', [{ id: 10, text: '계란', completed: false }], true);
  await expect('메모 배열 저장', 'PUT', '/family_stickies', [{ id: 11, text: '와이파이 비번', completed: false }], true);
  await expect('가계부 배열 저장', 'PUT', '/family_ledger', [{ id: 12, amount: 5500, date: '2026-10-28', desc: '마트' }], true);
  await expect('연속 일정 저장(endDate)', 'PUT', '/family_schedules', [{ id: 13, title: '여행', date: '2026-10-30', endDate: '2026-11-02', author: '가족' }], true);
  await expect('여행 배열 저장', 'PUT', '/family_trips', [{ id: 14, place: '강릉', date: '2026-10-28' }], true);
  await expect('음성 등록: 장보기 id 키 객체 단건 PUT', 'PUT', '/family_todos/1797645309901', { id: 1797645309901, text: '우유', completed: false, author: '진세' }, true);
  await expect('음성 등록: 메모 id 키 객체 단건 PUT', 'PUT', '/family_stickies/1797645309902', { id: 1797645309902, text: '메모', completed: false, date: '2026-12-19', author: '진세' }, true);
  await expect('음성 등록: 일정 id 키 객체 단건 PUT', 'PUT', '/family_schedules/1797645309903', { id: 1797645309903, title: '15:00 상담', date: '2026-12-20', author: '진세', isPrivate: false }, true);
  await expect('음성 등록: id 없는 일정 거부', 'PUT', '/family_schedules/1797645309904', { title: '상담', date: '2026-12-20' }, false);
  await expect('비공개 일정(진세) 읽기', 'GET', '/private_schedules/jinse', undefined, true);
  await expect('비공개 일정(지혜) 저장', 'PUT', '/private_schedules/jihye', [{ id: 15, title: '비밀', date: '2026-10-31' }], true, 'jihye');
  await expect('가족 명단: 본인 항목 읽기', 'GET', `/members/${UID.jinse}`, undefined, true);
  await expect('단축어(지혜 토큰) 주차 저장', 'PUT', '/parking_logs/20261028213000', parking(20261028213000, { author: '지혜' }), true, 'jihye');
  await expect('캘린더 목표/메모 읽기', 'GET', '/calendar_data', undefined, true);
  await expect('캘린더 목표 저장', 'PUT', '/calendar_data/calendar_goal_2026-11', '가족 여행', true);
  await expect('캘린더 메모 저장', 'PUT', '/calendar_data/calendar_memo_2026-11', '• 11-01 [가족] 여행', true);
  await expect('주차 개별 삭제', 'DELETE', '/parking_logs/20261028210000', undefined, true);
  await expect('주차 전체 삭제(clearAll)', 'DELETE', '/parking_logs', undefined, true);

  /* ── 🔧 차량 관리: 허용 ── */
  await expect('단축어A PUT /trip_pending/x1', 'PUT', '/trip_pending/x1', { startId: 20261113090000, startIso: '2026-11-13T09:00:00+09:00', lat: 36.63, lng: 127.43 }, true);
  await expect('출발 기록 읽기', 'GET', '/trip_pending', undefined, true);
  await expect('단축어B PUT /trip_logs/{14자리id}', 'PUT', '/trip_logs/20261113100000', trip(20261113100000), true);
  await expect('왕복 의심 운행 저장', 'PUT', '/trip_logs/20261113110000', trip(20261113110000, { distance_km: 0.4, elapsed_min: 45, flag: 'roundtrip_suspect' }), true);
  await expect('앱: 왕복 거리 수동 보정', 'PUT', '/trip_logs/20261113110000/manual_km', 12.5, true);
  await expect('운행 기록 읽기', 'GET', '/trip_logs', undefined, true);
  await expect('단축어B DELETE /trip_pending/x1', 'DELETE', '/trip_pending/x1', undefined, true);
  await expect('엑센트 출발 PUT /trip_pending/accent', 'PUT', '/trip_pending/accent', { startId: 20261115230000, startIso: '2026-11-15T23:00:00+09:00', lat: 36.64, lng: 127.43 }, true);
  await expect('엑센트 운행 저장', 'PUT', '/trip_logs/20261115233000', trip(20261115233000, { car: '엑센트' }), true);
  await expect('엑센트 출발 기록 삭제', 'DELETE', '/trip_pending/accent', undefined, true);
  await expect('계기판 X1 저장', 'PUT', '/odometer_logs/20261113120000', odo(20261113120000, 'X1', 12345), true);
  await expect('계기판 엑센트 저장', 'PUT', '/odometer_logs/20261113120100', odo(20261113120100, '엑센트', 150800), true);
  await expect('계기판 기록 읽기', 'GET', '/odometer_logs', undefined, true);
  await expect('정비 기준표 시드(차량 단위 객체)', 'PUT', '/maintenance_rules/x1', { engine_oil: rule({ name: '엔진오일 · 필터', interval_km: 16000, order: 1 }), tire_rotation: rule() }, true);
  await expect('정비 사용자 항목 추가', 'PUT', '/maintenance_rules/accent/custom_20261113130000', rule({ name: '타이어 위치 교환', interval_km: 4000, interval_months: 0, custom: true }), true);
  await expect('정비 기준표 읽기', 'GET', '/maintenance_rules', undefined, true);
  await expect('정비 사용자 항목 삭제', 'DELETE', '/maintenance_rules/accent/custom_20261113130000', undefined, true);
  await expect('정비 완료 기록', 'PUT', '/maintenance_logs/20261113140000', mlog(20261113140000), true);
  await expect('정비 이력 읽기', 'GET', '/maintenance_logs', undefined, true);
  await expect('정비 이력 삭제', 'DELETE', '/maintenance_logs/20261113140000', undefined, true);
  await expect('운행 기록 삭제', 'DELETE', '/trip_logs/20261113100000', undefined, true);
  await expect('계기판 기록 삭제', 'DELETE', '/odometer_logs/20261113120000', undefined, true);

  /* ── 차단: 비로그인 (토큰 없는 단축어·외부 접근) ── */
  const familyPaths = ['/parking_logs', '/family_todos', '/family_stickies', '/family_ledger', '/family_schedules', '/family_trips', '/calendar_data', '/trip_pending', '/trip_logs', '/odometer_logs', '/maintenance_rules', '/maintenance_logs', '/private_schedules/jinse'];
  for (const p of familyPaths) {
    await expect(`비로그인 읽기 ${p}`, 'GET', p, undefined, false, 'anon');
    await expect(`미등록 계정 읽기 ${p}`, 'GET', p, undefined, false, 'stranger');
  }
  await expect('비로그인 단축어 POST /parking_logs', 'POST', '/parking_logs', parking(20261028214000), false, 'anon');
  await expect('비로그인 PUT /parking_logs/{id}', 'PUT', '/parking_logs/20261028214100', parking(20261028214100), false, 'anon');
  await expect('미등록 계정 주차 저장', 'PUT', '/parking_logs/20261028214200', parking(20261028214200), false, 'stranger');
  await expect('비로그인 가계부 덮어쓰기', 'PUT', '/family_ledger', [{ id: 99, amount: 1 }], false, 'anon');
  await expect('비로그인 운행 저장', 'PUT', '/trip_logs/20261113160000', trip(20261113160000), false, 'anon');
  await expect('비로그인 출발 기록', 'PUT', '/trip_pending/x1', { startId: 20261113090000, lat: 36.6, lng: 127.4 }, false, 'anon');
  await expect('비로그인 캘린더 저장', 'PUT', '/calendar_data/calendar_goal_2026-12', 'x', false, 'anon');
  await expect('비공개 일정: 지혜가 진세 일정 읽기', 'GET', '/private_schedules/jinse', undefined, false, 'jihye');
  await expect('비공개 일정: 진세가 지혜 일정 쓰기', 'PUT', '/private_schedules/jihye', [{ id: 18 }], false);
  await expect('가족 명단: 다른 사람 항목 읽기', 'GET', `/members/${UID.jihye}`, undefined, false);
  await expect('PIN(폐기): 읽기', 'GET', '/auth_pins', undefined, false);
  await expect('PIN(폐기): 쓰기', 'PUT', '/auth_pins/jinse', 'b'.repeat(64), false);

  /* ── 차단되어야 하는 동작 (가족 계정이어도 거부) ── */
  await expect('루트 전체 읽기', 'GET', '/', undefined, false);
  await expect('루트 전체 덮어쓰기', 'PUT', '/', { hacked: true }, false);
  await expect('루트 전체 삭제', 'DELETE', '/', undefined, false);
  await expect('미등록 경로 쓰기', 'PUT', '/hack/test', { a: 1 }, false);
  await expect('미등록 경로 읽기', 'GET', '/legacy_unknown', undefined, false);
  await expect('주차: id 없는 데이터', 'PUT', '/parking_logs/abc', { car: 'X1', text: 'x' }, false);
  await expect('주차: 사진 500KB 초과', 'PUT', '/parking_logs/20261028212000', parking(20261028212000, { photoBase64: 'A'.repeat(600000) }), false);
  await expect('메모: 5000자 초과', 'PUT', '/family_stickies', [{ id: 16, text: 'x'.repeat(6000) }], false);
  await expect('비공개 일정 전체 목록 읽기', 'GET', '/private_schedules', undefined, false);
  await expect('비공개 일정: 다른 사용자 경로', 'PUT', '/private_schedules/evil', [{ id: 17 }], false);
  await expect('캘린더: 잘못된 키', 'PUT', '/calendar_data/evil', 'x', false);
  await expect('가족 명단(members) 전체 읽기', 'GET', '/members', undefined, false);
  await expect('가족 명단: 비로그인 개별 읽기', 'GET', '/members/someuid', undefined, false, 'anon');
  await expect('가족 명단: 클라이언트 쓰기', 'PUT', '/members/someuid', 'jinse', false);
  await expect('출발 기록: 미등록 차량 키', 'PUT', '/trip_pending/k5', { startId: 20261113090000, lat: 36.6, lng: 127.4 }, false);
  await expect('출발 기록: 좌표 문자열', 'PUT', '/trip_pending/x1', { startId: 20261113090000, lat: '36.6', lng: 127.4 }, false);
  await expect('출발 기록: 좌표 범위 밖', 'PUT', '/trip_pending/x1', { startId: 20261113090000, lat: 136.6, lng: 127.4 }, false);
  await expect('운행: 미등록 차량', 'PUT', '/trip_logs/20261113150000', trip(20261113150000, { car: 'K5' }), false);
  await expect('운행: 거리 1000km 초과', 'PUT', '/trip_logs/20261113150100', trip(20261113150100, { distance_km: 5000 }), false);
  await expect('운행: 14자리 아닌 키(POST 자동키)', 'POST', '/trip_logs', trip(20261113150200), false);
  await expect('운행: 잘못된 flag', 'PUT', '/trip_logs/20261113150300', trip(20261113150300, { flag: 'hack' }), false);
  await expect('계기판: 음수', 'PUT', '/odometer_logs/20261113150400', odo(20261113150400, 'X1', -5), false);
  await expect('계기판: 미등록 차량', 'PUT', '/odometer_logs/20261113150500', odo(20261113150500, 'K5', 1000), false);
  await expect('정비 기준: 미등록 차량 경로', 'PUT', '/maintenance_rules/evil', { a: rule() }, false);
  await expect('정비 기준: 잘못된 항목 키', 'PUT', '/maintenance_rules/x1/Bad-Key', rule(), false);
  await expect('정비 기준: 이름 없음', 'PUT', '/maintenance_rules/x1/no_name', rule({ name: '' }), false);
  await expect('정비 이력: 메모 100자 초과', 'PUT', '/maintenance_logs/20261113150600', mlog(20261113150600, { memo: 'x'.repeat(150) }), false);
  await expect('정비 이력: 날짜 형식 오류', 'PUT', '/maintenance_logs/20261113150700', mlog(20261113150700, { done_date: '11/13' }), false);


  /* ══════════ 🖼️ 디지털 액자 ══════════ */
  const idx = (extra = {}) => Object.assign({ createdAt: 2026112410150001, bytes: 401234, keyId: 'k1', orient: 'p', w: 1200, h: 1600, by: '진세' }, extra);
  const blob = (extra = {}) => Object.assign({ iv: 'AAAAAAAAAAAAAAAA', ct: 'Q'.repeat(5000), keyId: 'k1' }, extra);
  const dev = (extra = {}) => Object.assign({ name: 'iPhone XS', placement: '미정', infoBar: true, nightStart: '00:00', nightEnd: '06:00', watch: true, qrCard: true }, extra);

  /* 허용 */
  await expect('액자: 업로더 index 쓰기', 'PUT', F('index/2026112410150001'), idx(), true);
  await expect('액자: 업로더 blob 쓰기', 'PUT', F('blobs/2026112410150001'), blob(), true);
  await expect('액자: 지혜 업로드', 'PUT', F('index/2026112410160001'), idx({ by: '지혜', orient: 'l', w: 1600, h: 1200 }), true, 'jihye');
  await expect('액자: 업로더 설정 저장', 'PUT', F('settings'), { offlineText: '연결이 끊겼어요', showWeather: false }, true);
  await expect('액자: 업로더 기기 설정', 'PUT', F('devices/dev_xs000001'), dev(), true);
  await expect('액자: 업로더 기기 목록 읽기', 'GET', F('viewers'), undefined, true);
  await expect('액자 XS: index 읽기', 'GET', F('index'), undefined, true, 'frameXs');
  await expect('액자 XS: blob 개별 읽기', 'GET', F('blobs/2026112410150001'), undefined, true, 'frameXs');
  await expect('액자 XS: 설정 읽기', 'GET', F('settings'), undefined, true, 'frameXs');
  await expect('액자 XS: 기기 설정 읽기', 'GET', F('devices'), undefined, true, 'frameXs');
  await expect('액자 XS: 본인 승인 상태 읽기', 'GET', F(`viewers/${UID.frameXs}`), undefined, true, 'frameXs');
  await expect('액자 XS: 본인 하트비트', 'PUT', F('heartbeat/dev_xs000001'), { lastSeen: 1764000000000, appVersion: 'f0.1.0' }, true, 'frameXs');
  await expect('액자 iPad: 본인 하트비트', 'PUT', F('heartbeat/dev_ipad0001'), { lastSeen: 1764000000000 }, true, 'frameIpad');
  await expect('미등록 기기: 본인 등록 요청', 'PUT', F(`pending/${UID.stranger}`), { name: 'iPad mini', requestedAt: 1764000000000 }, true, 'stranger');
  await expect('미등록 기기: 본인 요청 상태 읽기', 'GET', F(`pending/${UID.stranger}`), undefined, true, 'stranger');
  await expect('업로더: 승인 대기 목록 읽기', 'GET', F('pending'), undefined, true);
  await expect('업로더: 기기 승인(viewers 쓰기)', 'PUT', F(`viewers/${UID.stranger}`), { deviceId: 'dev_new00001', approvedAt: 1764000000000, approvedBy: '진세' }, true);
  await expect('업로더: 승인 요청 삭제', 'DELETE', F(`pending/${UID.stranger}`), undefined, true);
  await expect('업로더: 사진 삭제(index)', 'DELETE', F('index/2026112410160001'), undefined, true);
  await expect('업로더: 푸시 구독 저장', 'PUT', `/push_subscriptions/${UID.jinse}/sub_abcdefgh`, { endpoint: 'https://web.push.apple.com/abc', p256dh: 'BKEY', auth: 'AUTH', createdAt: 1764000000000 }, true);
  await expect('업로더: VAPID 공개키 읽기', 'GET', '/push_config/vapidPublic', undefined, true);

  /* 거부 */
  await expect('액자 XS: 사진 쓰기', 'PUT', F('index/2026112410170001'), idx(), false, 'frameXs');
  await expect('액자 XS: blob 쓰기', 'PUT', F('blobs/2026112410170001'), blob(), false, 'frameXs');
  await expect('액자 XS: 설정 변경', 'PUT', F('settings'), { offlineText: 'x', showWeather: false }, false, 'frameXs');
  await expect('액자 XS: 다른 기기 하트비트', 'PUT', F('heartbeat/dev_ipad0001'), { lastSeen: 1764000000000 }, false, 'frameXs');
  await expect('액자 XS: 기기 목록 전체 읽기', 'GET', F('viewers'), undefined, false, 'frameXs');
  await expect('액자 XS: 자기 승인 쓰기', 'PUT', F(`viewers/${UID.frameXs}`), { deviceId: 'dev_xs000001', approvedAt: 2, approvedBy: '진세' }, false, 'frameXs');
  await expect('액자 XS: 가족 주차 읽기', 'GET', '/parking_logs', undefined, false, 'frameXs');
  await expect('액자 XS: 가족 가계부 읽기', 'GET', '/family_ledger', undefined, false, 'frameXs');
  await expect('액자 XS: 가족 일정 읽기', 'GET', '/family_schedules', undefined, false, 'frameXs');
  await expect('액자 XS: VAPID 공개키 읽기', 'GET', '/push_config/vapidPublic', undefined, false, 'frameXs');
  await expect('업로더: blob 전체 일괄 읽기', 'GET', F('blobs'), undefined, false);
  await expect('미등록 계정: index 읽기', 'GET', F('index'), undefined, false, 'stranger2');
  await expect('미등록 계정: blob 읽기', 'GET', F('blobs/2026112410150001'), undefined, false, 'stranger2');
  await expect('비로그인: index 읽기', 'GET', F('index'), undefined, false, 'anon');
  await expect('미등록 계정: 남의 uid로 요청', 'PUT', F(`pending/${UID.jinse}`), { name: 'x', requestedAt: 1 }, false, 'stranger2');
  await expect('미등록 계정: 다른 familyId 요청', 'PUT', `/frame/fam_aaaaaaaaaa/pending/${UID.stranger2}`, { name: 'x', requestedAt: 1 }, false, 'stranger2');
  await expect('미등록 계정: 승인 대기 목록 읽기', 'GET', F('pending'), undefined, false, 'stranger2');
  await expect('액자: blob 1MB 초과', 'PUT', F('blobs/2026112410180001'), blob({ ct: 'Q'.repeat(1000001) }), false);
  await expect('액자: 잘못된 orient', 'PUT', F('index/2026112410180002'), idx({ orient: 'x' }), false);
  await expect('액자: 잘못된 photoId', 'PUT', F('index/abc'), idx(), false);
  await expect('액자: 잘못된 업로더명', 'PUT', F('index/2026112410180003'), idx({ by: '해커' }), false);
  await expect('액자: 문구 80자 초과', 'PUT', F('settings'), { offlineText: 'x'.repeat(81), showWeather: false }, false);
  await expect('액자: 잘못된 장소값', 'PUT', F('devices/dev_xs000001'), dev({ placement: '회사' }), false);
  await expect('액자: 알림 기록 읽기', 'GET', F('alert'), undefined, false);
  await expect('액자: 알림 기록 쓰기', 'PUT', F('alert/dev_xs000001'), { sentAt: 1 }, false);
  await expect('푸시: 남의 구독 쓰기', 'PUT', `/push_subscriptions/${UID.jihye}/sub_abcdefgh`, { endpoint: 'https://x', p256dh: 'a', auth: 'b', createdAt: 1 }, false);
  await expect('푸시: http 엔드포인트', 'PUT', `/push_subscriptions/${UID.jinse}/sub_bbbbbbbb`, { endpoint: 'http://x', p256dh: 'a', auth: 'b', createdAt: 1 }, false);
  await expect('푸시: 액자 계정 구독', 'PUT', `/push_subscriptions/${UID.frameXs}/sub_abcdefgh`, { endpoint: 'https://x', p256dh: 'a', auth: 'b', createdAt: 1 }, false, 'frameXs');
  await expect('푸시: VAPID 개인키 읽기', 'GET', '/push_config_private', undefined, false);
  await expect('푸시: VAPID 공개키 쓰기', 'PUT', '/push_config/vapidPublic', 'x', false);

  /* ── 🔑 가족 공유 설정 (Gemini 키) ── */
  await expect('설정: Gemini 키 저장', 'PUT', '/app_config/gemini_key', 'k'.repeat(39), true);
  await expect('설정: Gemini 키 읽기(배우자)', 'GET', '/app_config/gemini_key', undefined, true, 'jihye');
  await expect('설정: 비로그인 읽기', 'GET', '/app_config/gemini_key', undefined, false, 'anon');
  await expect('설정: 미등록 계정 읽기', 'GET', '/app_config/gemini_key', undefined, false, 'stranger');
  await expect('설정: 액자 계정 읽기', 'GET', '/app_config/gemini_key', undefined, false, 'frameXs');
  await expect('설정: 정의되지 않은 항목', 'PUT', '/app_config/other', 'x', false);

  const failed = results.filter((r) => !r.ok);
  results.forEach((r) => console.log(`${r.ok ? 'PASS' : 'FAIL'}  [${r.want}] ${r.name}  (HTTP ${r.status})`));
  console.log(`\n총 ${results.length}건 / 실패 ${failed.length}건`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error('테스트 실행 오류:', e);
  process.exit(1);
});
