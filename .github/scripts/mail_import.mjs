/**
 * GOGO 스마트 매니저 - 네이버 메일 자동 적재기 (.github/scripts/mail_import.mjs)
 *
 * 네이버 IMAP(읽기 전용) → 광고/취소/명세서 제외 → 분류
 *   - 결제 메일 → family_ledger (가계부, confirmed:false 로 등록 → 앱에서 확인)
 *   - 예약 메일 → family_schedules 또는 private_schedules/<user> (일정)
 * 한국어 / 일본어 / 영어 메일 지원 (NFKC 정규화 후 공통 규칙 적용)
 *
 * 실행:
 *   node mail_import.mjs --self-test      ← 의존성 없이 파서 검증 (CI 선행 단계)
 *   node mail_import.mjs                  ← 실제 실행 (환경변수 필요)
 *
 * 환경변수:
 *   NAVER_IMAP_USER, NAVER_IMAP_PASS     (필수) 네이버 ID / 애플리케이션 비밀번호
 *   FIREBASE_SERVICE_ACCOUNT             (필수) 서비스 계정 JSON
 *   DRY_RUN=true|false                   true면 앱 데이터는 건드리지 않고 미리보기만 저장
 *   SINCE_DAYS=3                         조회 기간(일)
 *   REPROCESS=true|false                 처리 이력 무시하고 재분석 (중복 방지는 유지)
 *   AUTHOR=진세                          등록자 표기
 *   SCHEDULE_TARGET=family|private:jinse|private:jihye
 *   RESERVATION_TO_LEDGER=false          예약 메일의 결제 금액도 가계부에 넣을지
 *   DEFAULT_METHOD=삼성카드              결제수단 감지 실패 시 기본값
 *   NAVER_FOLDERS=INBOX                  쉼표 구분 메일함 목록
 *
 * ⚠️ 저장소가 Public 이므로 로그에는 건수만 출력한다. 제목/금액/가맹점은 절대 로그에 남기지 않는다.
 *    상세 결과는 관리자 전용 노드 mail_import_state/last_run 에 저장 (Firebase 콘솔에서 확인).
 */

import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/* ══════════════════════════════════════════════════
   1. 설정 (ledger.js 와 동기화 필요 항목 포함)
   ══════════════════════════════════════════════════ */
const DB_URL = 'https://gogo-manager-f0a68-default-rtdb.firebaseio.com';
const PROJECT_ID = 'gogo-manager-f0a68';
const LEDGER_PATH = 'family_ledger';
const LEDGER_MAX = 2000;      // app.js createDataStore maxItems 와 동일
const SCHEDULE_MAX = 1000;
const STATE_PATH = 'mail_import_state';
const PROCESSED_TTL_DAYS = 120;
const MAX_HEADERS = 500;
const MAX_DOWNLOADS = 150;
const KST_MS = 9 * 3600 * 1000;

// ledger.js CONFIG 와 동일하게 유지
const FIXED_KEYWORDS = ['이자', '차량', '관리비', '유류', '보험', '교육', '운동', '통신', '곗돈'];
const LIVING_EXCLUSIONS = ['교육', '운동', '고정', '이자', '보험', '차량', '통신', '관리비', '유류', '곗돈'];

// 가맹점/제목 → 세부분류(가계부 키워드). 위에서부터 첫 매칭 적용
const CATEGORY_RULES = [
  [/배달의민족|배민|요기요|쿠팡이츠|땡겨요/, '외식'],
  [/스타벅스|투썸|이디야|메가커피|메가MGC|빽다방|폴바셋|블루보틀|컴포즈|starbucks|ドトール|タリーズ/i, '카페'],
  [/이마트|홈플러스|롯데마트|코스트코|컬리|노브랜드|트레이더스|GS더프레시|하나로마트|오아시스마켓|イオン|スーパー/i, '식비'],
  [/올리브영|다이소|ダイソー|ドラッグストア|マツモトキヨシ/, '생필품'],
  [/약국|병원|의원|치과|한의원|薬局|クリニック|pharmacy/i, '의료'],
  [/교보문고|예스24|yes24|알라딘|리디|밀리의서재|kindle/i, '취미'],
  [/무신사|29cm|지그재그|에이블리|유니클로|uniqlo|자라|zara|ユニクロ/i, '패션'],
  [/SK에너지|GS칼텍스|S-?OIL|현대오일뱅크|알뜰주유|주유소/i, '유류비'],
  [/SK텔레콤|LG유플러스|LGU\+|통신요금/i, '통신비'],
  [/넷플릭스|netflix|유튜브|youtube|디즈니|disney|티빙|웨이브|쿠팡플레이|spotify|멜론|icloud|apple\s*music/i, '취미']
];

/* ══════════════════════════════════════════════════
   2. 분류 규칙 (제목 기준, NFKC 정규화 후)
   ══════════════════════════════════════════════════ */
const AD_RE = /\(\s*광고\s*\)|\[\s*광고\s*\]|^\s*광고\s*[:\]]|【\s*(PR|広告)\s*】|\[\s*(AD|PR|広告)\s*\]|\(\s*(AD|PR|広告)\s*\)|뉴스레터|newsletter|メルマガ|メールマガジン/i;
const CANCEL_RE = /취소|환불|キャンセル|払い戻し|返金|cancel|refund/i;
const STATEMENT_RE = /명세서|청구서|이용\s*대금|결제\s*예정|결제\s*실패|결제\s*오류|결제\s*수단|미결제|ご請求予定|お支払い予定|支払い失敗|statement|payment (failed|due|reminder|method)|upcoming payment/i;
const SHIPPING_RE = /배송\s*(시작|완료|중|출발|안내)|발송\s*(완료|안내)|発送|お届け予定|shipped|out for delivery|delivered/i;
const PROMO_RE = /특가|할인|쿠폰|이벤트|혜택\s*안내|예약하세요|예매하세요|セール|クーポン|キャンペーン|今すぐ予約|\bsale\b|% ?off|\bdeal|book now|reserve now/i;
const RES_RE = /예약\s*(이\s*)?(확정|완료|확인|접수|내역|안내)|예약번호|예매\s*(가\s*)?(완료|확인|확정|내역)|탑승권|항공권|e-?티켓|이티켓|여정\s*안내|체크인\s*안내|ご予約|予約(確認|完了|確定|内容|受付)|搭乗|eチケット|旅程|booking (confirm|confirmation|details|is confirmed)|reservation (confirm|confirmed|confirmation|details)|your (booking|reservation|trip|itinerary|flight)|itinerary|e-?ticket|check-?in (info|reminder|details)/i;
const PAY_RE = /결제\s*(가\s*)?(완료|내역|안내)|결제되었습니다|승인\s*(내역|안내|완료)|구매\s*(가\s*)?완료|주문\s*(이\s*)?(완료|확인|내역)|(결제|주문|구매)하신\s*내역|영수증|입금\s*확인|자동\s*결제|정기\s*결제|ご購入|ご注文|注文(確認|完了)|決済(完了|のお知らせ)|お支払い(の)?(完了|確認)|領収書|ご利用(明細|のお知らせ)|receipt|payment (confirmation|received|successful|complete)|order (confirmation|confirmed|receipt)|your order|thanks? (you )?for your (order|purchase)|purchase confirmation/i;

/* 일정 라벨 (우선순위 순서) */
const START_LABELS = [
  /체크인|입실|チェックイン|check-?in(?!\s*(online|now|opens?))/i,
  /이용\s*일(시|자)?|방문\s*일(시|자)?|관람\s*일(시)?|공연\s*일(시)?|ご利用日(時)?|来店日(時)?|ご来店|公演日(時)?|date of (stay|visit|event)|event date|visit date/i,
  /출발|가는\s*편|탑승\s*일(시)?|出発|往路|搭乗日|departure|depart|outbound|flight date/i,
  /예약\s*일(시|자)|ご予約日(時)?|予約日(時)?|reservation date|date\s*(&|and)\s*time/i
];
const END_LABELS = [
  /체크아웃|퇴실|チェックアウト|check-?out/i,
  /귀국|오는\s*편|復路|帰り|\breturn\b|inbound/i
];

const SCHEDULE_ICONS = [
  [/항공|비행기|flight|airline|airport|航空|フライト|\b(ICN|GMP|NRT|HND|KIX|FUK|CJU|PUS)\b/i, '✈️'],
  [/호텔|숙소|숙박|펜션|리조트|에어비앤비|airbnb|hotel|ホテル|宿泊|旅館|booking\.com|agoda|아고다|야놀자|여기어때|expedia|楽天トラベル|じゃらん/i, '🏨'],
  [/KTX|SRT|코레일|新幹線|\bJR\b|列車|train|rail/i, '🚄'],
  [/공연|콘서트|티켓|예매|인터파크|멜론티켓|에버랜드|롯데월드|놀이공원|테마파크|입장권|ticket|チケット|公演|映画|CGV|메가박스|롯데시네마|ディズニー|USJ/i, '🎫'],
  [/캐치테이블|레스토랑|식당|restaurant|レストラン|一休|食べログ|tablecheck|opentable|dining/i, '🍽️'],
  [/병원|진료|검진|クリニック|clinic|hospital/i, '🏥']
];

/* ══════════════════════════════════════════════════
   3. 공용 유틸
   ══════════════════════════════════════════════════ */
const norm = (s) => String(s || '')
  .normalize('NFKC')
  .replace(/[​-‍﻿]/g, '')
  .replace(/\r/g, '')
  .replace(/[ \t 　]+/g, ' ');

function htmlToText(html) {
  if (!html) return '';
  return String(html)
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&yen;/gi, '¥')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

const pad2 = (n) => String(n).padStart(2, '0');
const kstYmd = (date) => new Date(date.getTime() + KST_MS).toISOString().slice(0, 10);

function toYmd(y, m, d) {
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

const ymdToMs = (ymd) => Date.parse(`${ymd}T00:00:00Z`);
const daysDiff = (a, b) => Math.round((ymdToMs(b) - ymdToMs(a)) / 86400000);
const addDays = (ymd, n) => new Date(ymdToMs(ymd) + n * 86400000).toISOString().slice(0, 10);

function inferYear(m, d, refYmd) {
  const refY = Number(refYmd.slice(0, 4));
  const cand = toYmd(refY, m, d);
  if (!cand) return null;
  return daysDiff(refYmd, cand) < -30 ? toYmd(refY + 1, m, d) : cand;
}

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const shortHash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 20);

/* ══════════════════════════════════════════════════
   4. 날짜 / 시간 / 금액 추출
   ══════════════════════════════════════════════════ */
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MON = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[a-z]*\\.?';

const DATE_PATTERNS = [
  { re: /(20\d{2})\s*[.\-\/년年]\s*(\d{1,2})\s*[.\-\/월月]\s*(\d{1,2})(?!\d)\s*[일日]?/g, f: (m) => [+m[1], +m[2], +m[3]] },
  { re: /(?<![\d.\/\-])(\d{1,2})\s*[월月]\s*(\d{1,2})\s*[일日]/g, f: (m) => [null, +m[1], +m[2]] },
  { re: new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b,?(?:\\s*(20\\d{2}))?`, 'g'), f: (m) => [m[3] ? +m[3] : null, MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2]] },
  { re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MON}(?:,?\\s*(20\\d{2}))?`, 'g'), f: (m) => [m[3] ? +m[3] : null, MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]] }
];

function extractTime(after) {
  // 같은 줄 우선, 같은 줄이 비어 있으면 다음 줄까지
  const lines = after.split('\n');
  let win = lines[0] || '';
  if (win.replace(/[\s()（）~〜\-–,]/g, '').length < 3 && lines.length > 1) win += ` ${lines[1]}`;
  win = win.slice(0, 40);
  let m = win.match(/(오전|오후|午前|午後)?\s*(\d{1,2}):(\d{2})\s*(AM|PM|am|pm)?/);
  if (m) {
    let h = Number(m[2]);
    const mi = Number(m[3]);
    const pm = /오후|午後|pm/i.test(`${m[1] || ''}${m[4] || ''}`);
    const am = /오전|午前|am/i.test(`${m[1] || ''}${m[4] || ''}`);
    if (pm && h < 12) h += 12;
    if (am && h === 12) h = 0;
    if (h <= 23 && mi <= 59) return `${pad2(h)}:${pad2(mi)}`;
  }
  m = win.match(/(오전|오후|午前|午後)\s*(\d{1,2})\s*[시時](?:\s*(\d{1,2})\s*[분分])?/);
  if (m) {
    let h = Number(m[2]);
    if (/오후|午後/.test(m[1]) && h < 12) h += 12;
    if (/오전|午前/.test(m[1]) && h === 12) h = 0;
    const mi = Number(m[3] || 0);
    if (h <= 23 && mi <= 59) return `${pad2(h)}:${pad2(mi)}`;
  }
  return null;
}

function findDates(text, refYmd) {
  const used = [];
  const out = [];
  for (const p of DATE_PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text)) !== null) {
      const s = m.index;
      const e = s + m[0].length;
      if (used.some(([a, b]) => s < b && e > a)) continue;
      const [y, mo, d] = p.f(m);
      const ymd = y ? toYmd(y, mo, d) : inferYear(mo, d, refYmd);
      if (!ymd) continue;
      used.push([s, e]);
      out.push({ ymd, index: s, time: extractTime(text.slice(e, e + 120)) });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

function findLabeledDate(text, labels, refYmd, minYmd) {
  for (const label of labels) {
    const re = new RegExp(label.source, `${label.flags.replace('g', '')}g`);
    let m;
    while ((m = re.exec(text)) !== null) {
      const seg = text.slice(m.index + m[0].length, m.index + m[0].length + 150);
      const hit = findDates(seg, refYmd).find((d) => !minYmd || d.ymd >= minYmd);
      if (hit) return hit;
    }
  }
  return null;
}

const CUR_MAP = { '₩': 'KRW', KRW: 'KRW', '원': 'KRW', '¥': 'JPY', JPY: 'JPY', '円': 'JPY', '엔': 'JPY', '$': 'USD', 'US$': 'USD', USD: 'USD', '달러': 'USD', '€': 'EUR', EUR: 'EUR' };
const MONEY_RE = /(?:(₩|KRW|¥|JPY|US\$|\$|USD|€|EUR)\s?(-?[0-9][0-9,]*(?:\.[0-9]{1,2})?))|(?:(-?[0-9][0-9,]*(?:\.[0-9]{1,2})?)\s?(원|円|KRW|JPY|USD|EUR|달러|엔))/g;

function parseMoneyAll(text) {
  const out = [];
  MONEY_RE.lastIndex = 0;
  let m;
  while ((m = MONEY_RE.exec(text)) !== null) {
    const sym = m[1] || m[4];
    const raw = m[2] || m[3];
    const value = Number(String(raw).replace(/,/g, ''));
    const cur = CUR_MAP[sym];
    if (!cur || !Number.isFinite(value) || value <= 0) continue;
    out.push({ cur, value, raw: `${sym === '원' || sym === '円' || sym === '엔' || sym === '달러' ? '' : sym}${raw}${sym === '원' || sym === '円' || sym === '엔' || sym === '달러' ? sym : ''}`, index: m.index });
  }
  return out;
}

const AMOUNT_LABELS = [
  /(총|최종|실)\s*결제\s*금액|결제하신\s*금액|お支払い?(総)?金額|お支払合計|ご請求金額|grand total|total charged|amount charged|total paid|amount paid|order total|payment total/i,
  /결제\s*금액|승인\s*금액|이용\s*금액|청구\s*금액|주문\s*금액|상품\s*금액|決済金額|ご利用金額|お支払い|payment amount|\bamount\b/i,
  /합계|총\s*금액|총액|合計|総額|(?<![a-z])total/i
];

function findAmount(text) {
  for (const label of AMOUNT_LABELS) {
    const re = new RegExp(label.source, `${label.flags.replace('g', '')}g`);
    let m;
    while ((m = re.exec(text)) !== null) {
      const seg = text.slice(m.index + m[0].length, m.index + m[0].length + 80);
      const hit = parseMoneyAll(seg)[0];
      if (hit) return { ...hit, labeled: true };
    }
  }
  const all = parseMoneyAll(text);
  if (!all.length) return null;
  const cur = all[0].cur;
  const best = all.filter((a) => a.cur === cur).sort((a, b) => b.value - a.value)[0];
  return { ...best, labeled: false };
}

function detectMethod(text, fromStr, fallback) {
  const t = `${fromStr}\n${text}`;
  if (/청주\s*(페이|사랑\s*상품권)/.test(t)) return '청주페이';
  if (/토스\s*(뱅크|페이(?!먼츠))/.test(t)) return '토스';
  if (/삼성\s*카드/.test(t)) return '삼성카드';
  if (/계좌\s*이체|무통장|실시간\s*이체|銀行振込|bank transfer/i.test(t)) return '계좌이체';
  if (/(신한|현대|KB\s*국민|국민|롯데|우리|하나|BC|비씨|NH|농협|씨티|카카오뱅크|토스뱅크)\s*카드|신용\s*카드|체크\s*카드|VISA|Master\s*Card|MasterCard|JCB|AMEX|American Express|네이버\s*페이|카카오\s*페이|토스\s*페이|페이코|PAYCO|Apple\s*Pay|PayPal|クレジットカード/i.test(t)) return '신용카드';
  return fallback;
}

function detectPlace(text, fromName, fromAddr) {
  const m = text.match(/(?:가맹점\s*명?|이용\s*가맹점|사용처|판매처|판매자|상호\s*명?|상점\s*명|ショップ名|店舗名|販売(?:者|元)|加盟店|merchant|sold by|seller)\s*[:：]?\s*([^\n]{2,40})/i);
  if (m && m[1].trim().replace(/[:：\s]/g, '').length >= 2) return clip(m[1].replace(/^[:：\s]+/, ''), 30);
  const name = String(fromName || '').replace(/["'<>]/g, '').replace(/no-?reply|noreply|notification|info|알림|お知らせ/gi, '').trim();
  if (name.length >= 2) return clip(name, 30);
  const dom = String(fromAddr || '').split('@')[1] || '';
  return clip(dom.split('.').slice(-3, -1).filter((x) => !/^(co|com|ne|or|mail|email)$/.test(x)).pop() || dom, 30);
}

/* 쿠팡 주문 메일은 표의 "판매자" 머리글 때문에 detectPlace가 품목 행을 집어 가므로 발신자로 먼저 판정.
   KICC 등 PG 메일은 발신자가 PG사이므로 제목의 "○○에서 결제하신 내역"에서 사용처를 읽음 */
function detectPlaceMail(subject, text, fromName, fromAddr) {
  const from = `${fromName || ''} ${fromAddr || ''}`;
  if (/coupang\.com|쿠팡/i.test(from) && !/쿠팡\s*이츠|쿠팡\s*플레이/.test(from)) return '쿠팡';
  const pg = /,\s*([^,\n]{1,30}?)\s*에서\s*(?:\[[^\]\n]*\]\s*)?(?:결제|주문|구매)하신/.exec(subject);
  if (pg) {
    const merchant = splitMerchant(pg[1]).merchant;
    if (merchant.replace(/\s/g, '').length >= 2) return clip(merchant, 30);
  }
  return detectPlace(text, fromName, fromAddr);
}

/* 쿠팡 주문 메일 "구매 상세내역" 표 (상품명 · 쿠팡가 · 수량 · 구매금액 · 판매자).
   단가 × 수량 = 구매금액이 맞는 행만 품목으로 인정 */
function parseOrderItems(text) {
  const t = String(text || '');
  const ROW = /^(.{2,120}?)\s+([0-9][0-9,]*)\s*원\s+([0-9]{1,3})\s+([0-9][0-9,]*)\s*원(?:\s+\S.{0,30})?$/;
  const toNum = (v) => Number(String(v).replace(/,/g, ''));
  const push = (out, m) => {
    const unit = toNum(m[2]);
    const qty = Number(m[3]);
    const total = toNum(m[4]);
    if (!(unit > 0) || !(qty >= 1) || !(total > 0) || total !== unit * qty) return;
    out.push({ name: clip(m[1].trim(), 60), qty, price: unit, total });
  };
  const items = [];
  for (const line of t.split('\n')) {
    const m = ROW.exec(line.trim());
    if (m) push(items, m);
    if (items.length >= 30) return items;
  }
  if (items.length) return items;
  /* 표가 셀 단위 줄바꿈으로 풀린 경우: 구매 상세내역 ~ 결제 정보 구간을 한 줄로 합쳐 재시도 */
  const head = /구매\s*상세\s*내역[\s\S]*?판매자/.exec(t);
  const tail = /결제\s*정보/.exec(t);
  if (!head || !tail || tail.index <= head.index) return items;
  const sec = t.slice(head.index + head[0].length, tail.index).replace(/\s+/g, ' ').trim();
  const G = /(.{2,120}?)\s([0-9][0-9,]*)\s*원\s([0-9]{1,3})\s([0-9][0-9,]*)\s*원(?:\s(?:쿠팡\(주\)|\S*\(주\)|\S*㈜))?/g;
  let m;
  while ((m = G.exec(sec)) !== null && items.length < 30) push(items, m);
  return items;
}

function itemsSummary(items) {
  const first = String(items[0].name).split(',')[0].trim();
  return clip(items.length > 1 ? `${first} 외 ${items.length - 1}건` : first, 40);
}

function kstMs(y, mo, d, h, mi) {
  const p2 = (n) => String(n).padStart(2, '0');
  const ms = Date.parse(`${y}-${p2(mo)}-${p2(d)}T${p2(h)}:${p2(mi)}:00+09:00`);
  return Number.isFinite(ms) ? ms : null;
}

function detectCategory(hay) {
  for (const [re, cat] of CATEGORY_RULES) if (re.test(hay)) return cat;
  return '기타';
}

/* js/ledger.js splitMerchant 와 동일하게 유지 */
export function splitMerchant(raw) {
  const LABEL = /\s*(결제\s*금액|승인\s*번호|결제\s*일|주문\s*번호|결제\s*수단|거래\s*일)[\s\S]*$/;
  const parts = String(raw || '').split(/\s*(?:주문\s*)?상품명\s*[:：]?\s*/);
  const merchant = parts[0].replace(LABEL, '').replace(/\(주\)|㈜|주식회사|\(쿠페이\)/g, '').trim();
  let item = (parts[1] || '').replace(LABEL, '').replace(/(\s+\d)?\s*(…|\.{3})\s*$/, '').trim();
  const bracket = /^\[([^\]]{2,30})\]/.exec(item);
  if (bracket) item = bracket[1].trim();
  return { merchant, item };
}
const FOOD_RE = /요거트|요구르트|우유|치즈|달걀|계란|유정란|가지|호박|양파|감자|고구마|대파|쪽파|마늘|당근|버섯|배추|상추|오이|토마토|채소|야채|과일|사과|바나나|딸기|귤|포도|고기|소고기|돼지|닭|생선|연어|새우|두부|김치|쌀|라면|과자|빵|음료|커피|생수|밀키트|반찬/;
const HOUSEHOLD_RE = /워시|샴푸|로션|세제|기저귀|물티슈|휴지|치약|칫솔|수세미/;

const evalFixedStatus = (t) => (!t ? '-' : (FIXED_KEYWORDS.some((k) => t.includes(k)) ? 'O' : 'X'));
const evalLivingStatus = (t) => (!t ? '-' : (LIVING_EXCLUSIONS.some((k) => t.includes(k)) ? 'X' : 'O'));

function cleanSubject(subject) {
  return clip(String(subject || '')
    .replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, '')
    .replace(/(이|가)?\s*(확정|완료)\s*(되었습니다|됐습니다|되었어요)\.?|안내\s*(드립니다|입니다)\.?|のお知らせ|が(確定|完了)しました|has been confirmed|is confirmed/gi, '')
    .replace(/\s{2,}/g, ' '), 40);
}

/* ══════════════════════════════════════════════════
   5. 분류 + 파싱 (순수 함수 → 셀프테스트 대상)
   ══════════════════════════════════════════════════ */
function classify(subject) {
  const s = norm(subject);
  if (AD_RE.test(s)) return 'ad';
  if (CANCEL_RE.test(s)) return 'cancel';
  if (STATEMENT_RE.test(s)) return 'statement';
  if (SHIPPING_RE.test(s)) return 'shipping';
  if (PROMO_RE.test(s)) return 'promo';
  if (RES_RE.test(s)) return 'reservation';
  if (PAY_RE.test(s)) return 'payment';
  return 'none';
}

/**
 * @param {{subject:string, fromName:string, fromAddr:string, date:Date, text:string, messageId:string}} mail
 * @param {{author:string, defaultMethod:string, fx:Object, isPrivate:boolean, reservationToLedger:boolean}} opt
 * @returns {{kind:string, srcId:string, ledger?:Object, schedule?:Object, reason?:string}}
 */
function parseMail(mail, opt) {
  const subject = norm(mail.subject);
  const text = norm(mail.text);
  const fromStr = `${mail.fromName || ''} <${mail.fromAddr || ''}>`;
  const date = mail.date instanceof Date && !Number.isNaN(mail.date.getTime()) ? mail.date : new Date();
  const mailYmd = kstYmd(date);
  const srcId = mail.srcId || shortHash(mail.messageId || `${fromStr}|${subject}|${date.toISOString()}`);
  const kind = classify(subject);
  const baseId = date.getTime();
  const result = { kind, srcId, mailYmd };

  if (kind === 'payment' || (kind === 'reservation' && opt.reservationToLedger)) {
    const amt = findAmount(text);
    if (amt) {
      let krw = amt.value;
      let orig = '';
      if (amt.cur !== 'KRW') {
        const rate = opt.fx[amt.cur];
        krw = rate ? Math.round(amt.value * rate) : 0;
        orig = amt.raw;
      }
      if (krw >= 1 && krw <= 50000000) {
        const rawPlace = detectPlaceMail(subject, text, mail.fromName, mail.fromAddr);
        const split = splitMerchant(rawPlace);
        const place = split.merchant || rawPlace;
        /* 상품명은 30자로 잘리기 전 본문에서 다시 추출 */
        const itemLine = text.match(/(?:주문\s*)?상품명\s*[:：]?\s*([^\n]{2,80})/);
        const item = clip(splitMerchant(`상품명 ${itemLine ? itemLine[1] : split.item}`).item, 40);
        let category = detectCategory(`${place}\n${subject}\n${fromStr}`);
        if (category === '기타') category = detectCategory(text.slice(0, 500));
        /* 품목 표(쿠팡 주문 메일)가 있으면 품목 합계로 검증. 불일치하면 확인 필요 */
        const items = parseOrderItems(text);
        let itemsMismatch = false;
        if (items.length) {
          const sum = items.reduce((a, b) => a + b.total, 0);
          const shipM = /배송비\s*([0-9][0-9,]*)\s*원/.exec(text);
          const ship = shipM ? Number(shipM[1].replace(/,/g, '')) : 0;
          const goodsM = /상품\s*가격\s*([0-9][0-9,]*)\s*원/.exec(text);
          const goods = goodsM ? Number(goodsM[1].replace(/,/g, '')) : null;
          itemsMismatch = !(sum === goods || sum === Math.round(krw) || sum + ship === Math.round(krw));
        }
        const needsReview = !amt.labeled || amt.cur !== 'KRW' || itemsMismatch;
        if (category === '기타' && HOUSEHOLD_RE.test(item)) category = '생필품';
        if (category === '기타' && items.length) {
          const food = items.filter((x) => FOOD_RE.test(x.name)).length;
          const home = items.filter((x) => HOUSEHOLD_RE.test(x.name)).length;
          if (food > 0 && food >= home) category = '식비';
          else if (home > 0) category = '생필품';
        }
        const summary = items.length ? itemsSummary(items) : (item || (/결제\s*내역/.test(subject) ? '전자상거래 결제' : cleanSubject(subject)));
        const desc = clip(`📧${needsReview ? '❓' : ''} ${summary}${orig ? ` (${orig})` : ''}`, 60);
        /* 쿠팡 결제는 쿠팡 메일의 토스뱅크카드쿠페이, KICC 메일의 하나카드 모두 '토스' (진세 지정) */
        let method = detectMethod(text, fromStr, opt.defaultMethod);
        if (place === '쿠팡' && /하나\s*카드|토스\s*뱅크/.test(text)) method = '토스';
        const approval = /승인\s*번호\s*[:：]?\s*([0-9A-Za-z]{4,20})/.exec(text);
        const paid = /결제\s*일시\s*[:：]?\s*(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(text);
        const paidAt = (paid && kstMs(paid[1], paid[2], paid[3], paid[4], paid[5])) || date.getTime();
        result.ledger = {
          id: baseId,
          date: mailYmd,
          month: mailYmd.slice(0, 7),
          amount: Math.round(krw),
          desc,
          category,
          place,
          method,
          author: opt.author,
          confirmed: false,
          statusFixed: evalFixedStatus(category),
          statusLiving: evalLivingStatus(category),
          source: 'naver-mail',
          srcId,
          needsReview,
          paidAt,
          ...(approval ? { approvalNo: approval[1] } : {}),
          ...(items.length ? { items } : {})
        };
      } else {
        result.reason = 'amount_out_of_range';
      }
    } else if (kind === 'payment') {
      result.reason = 'amount_not_found';
    }
  }

  if (kind === 'reservation') {
    const minYmd = addDays(mailYmd, -1);
    let start = findLabeledDate(text, START_LABELS, mailYmd, minYmd);
    let needsReview = false;
    if (!start) {
      const maxYmd = addDays(mailYmd, 400);
      start = findDates(`${subject}\n${text}`, mailYmd).find((d) => d.ymd >= mailYmd && d.ymd <= maxYmd) || null;
      needsReview = true;
    }
    if (start) {
      const end = findLabeledDate(text, END_LABELS, mailYmd, start.ymd);
      const endYmd = end && end.ymd > start.ymd && daysDiff(start.ymd, end.ymd) <= 60 ? end.ymd : null;
      // 제목·발신자 우선 판정 → 없을 때만 본문 (본문의 부수 단어로 오분류 방지)
      const head = `${subject}\n${fromStr}`;
      const icon = (SCHEDULE_ICONS.find(([re]) => re.test(head))
        || SCHEDULE_ICONS.find(([re]) => re.test(text.slice(0, 3000)))
        || [null, '📌'])[1];
      const title = clip(`${icon} ${start.time ? `${start.time} ` : ''}${cleanSubject(subject)}${needsReview ? ' ❓' : ''}`, 50);
      result.schedule = {
        id: baseId,
        title,
        date: start.ymd,
        endDate: endYmd,
        author: opt.author,
        isPrivate: !!opt.isPrivate,
        source: 'naver-mail',
        srcId,
        needsReview
      };
    } else {
      result.reason = 'date_not_found';
    }
  }
  return result;
}

/**
 * Firebase 목록 노드에 병합 (읽기는 배열·객체 모두 지원, 저장 형식은 호출부에서 앱과 동일하게 결정)
 * - srcId 중복 / (가계부) 같은 날짜+같은 금액 / (일정) 같은 날짜+같은 제목 → 건너뜀
 */
const normPlace = (v) => String(v || '').replace(/\(주\)|㈜|주식회사|\s/g, '').toLowerCase();
const DUP_WINDOW_MS = 30 * 60000;

/* 가계부 중복 판정. 메일끼리는 사용처 + 결제 시각(±30분)까지 보고, 문자·수기·음성 등은 기존 규칙(날짜 + 금액) */
function findLedgerDup(arr, it) {
  const amt = Number(it.amount);
  for (const x of arr) {
    if (!x || x.date !== it.date || Number(x.amount) !== amt) continue;
    if (x.source !== 'naver-mail' || it.source !== 'naver-mail') return x;
    if (normPlace(x.place) !== normPlace(it.place)) continue;
    if (x.paidAt && it.paidAt && Math.abs(Number(x.paidAt) - Number(it.paidAt)) > DUP_WINDOW_MS) continue;
    return x;
  }
  return null;
}

/* 같은 결제의 메일이 또 왔을 때: 새 항목은 만들지 않고 빠진 정보만 보강 */
function enrichLedger(x, it) {
  x.mailSrcIds = Array.from(new Set([...(Array.isArray(x.mailSrcIds) ? x.mailSrcIds : []), it.srcId].filter(Boolean)));
  if (x.source === 'sms') {
    /* 문자로 먼저 등록한 건은 메일의 상품명만 보강 */
    if (!x.confirmed && !x.mailSrcId) {
      x.desc = it.desc;
      x.mailSrcId = it.srcId;
      if (x.category === '기타' && it.category && it.category !== '기타') {
        x.category = it.category;
        x.statusFixed = it.statusFixed;
        x.statusLiving = it.statusLiving;
      }
    }
    if (it.items && !x.items) x.items = it.items;
    return;
  }
  if (x.source !== 'naver-mail') return;
  if (it.items && !x.items) {
    x.items = it.items;
    if (!x.confirmed) {
      x.desc = it.desc;
      if (x.category === '기타' && it.category && it.category !== '기타') {
        x.category = it.category;
        x.statusFixed = it.statusFixed;
        x.statusLiving = it.statusLiving;
      }
    }
  }
  if (it.approvalNo && !x.approvalNo) x.approvalNo = it.approvalNo;
  if (it.paidAt && (!x.paidAt || (it.approvalNo && !x.approvalNo))) x.paidAt = it.paidAt;
  if (!x.confirmed && it.method === '토스' && x.method !== '토스' && normPlace(x.place) === normPlace(it.place) && normPlace(it.place) === '쿠팡') x.method = '토스';
  if (!x.confirmed && x.needsReview && !it.needsReview && it.items) x.needsReview = false;
}

function mergeItems(current, newItems, max, kind) {
  const arr = current
    ? (Array.isArray(current) ? current : Object.values(current)).filter((x) => x && typeof x === 'object')
    : [];
  const srcIds = new Set(arr.flatMap((x) => [x.srcId, x.mailSrcId, ...(Array.isArray(x.mailSrcIds) ? x.mailSrcIds : [])]).filter(Boolean));
  const ids = new Set(arr.map((x) => String(x.id)));
  const dupKeys = new Set(arr.map((x) => (kind === 'ledger' ? '' : `${x.date}|${x.title}`)));
  const stats = { added: 0, dupSrc: 0, dupContent: 0 };
  for (const it of newItems) {
    if (srcIds.has(it.srcId)) { stats.dupSrc++; continue; }
    if (kind === 'ledger') {
      const dup = findLedgerDup(arr, it);
      if (dup) {
        enrichLedger(dup, it);
        srcIds.add(it.srcId);
        stats.dupContent++;
        continue;
      }
    } else {
      const k = `${it.date}|${it.title}`;
      if (dupKeys.has(k)) { stats.dupContent++; continue; }
      dupKeys.add(k);
    }
    let id = Number(it.id) || Date.now();
    while (ids.has(String(id))) id++;
    ids.add(String(id));
    srcIds.add(it.srcId);
    arr.push({ ...it, id });
    stats.added++;
  }
  arr.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
  return { list: arr.slice(0, max), stats };
}

/* ══════════════════════════════════════════════════
   6. 실행부 (IMAP → 파싱 → Firebase)
   ══════════════════════════════════════════════════ */
function envBool(name, def = false) {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  if (!v) return def;
  return v === 'true' || v === '1' || v === 'yes';
}

/** auto 조회 기간: 마지막 실적재 시각 기준 경과일 + 1일 여유 (3~90일로 제한, 중복은 처리 이력으로 차단) */
const AUTO_FIRST_DAYS = 30;
function resolveAutoSinceDays(lastAt, now) {
  const elapsed = Math.ceil(Math.max(0, now - lastAt) / 86400000);
  return Math.min(Math.max(elapsed + 1, 3), 90);
}

async function loadFx() {
  const fx = { USD: 1400, JPY: 9.3, EUR: 1500 };
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/KRW', { signal: AbortSignal.timeout(8000) });
    const j = await res.json();
    if (j && j.result === 'success' && j.rates) {
      for (const c of Object.keys(fx)) {
        const r = Number(j.rates[c]);
        if (r > 0) fx[c] = Math.round((1 / r) * 1000) / 1000;
      }
      console.log('환율 조회 완료 (실시간)');
    }
  } catch (e) {
    console.log('::warning::환율 조회 실패 → 기본 환율 사용');
  }
  return fx;
}

async function main() {
  const user = String(process.env.NAVER_IMAP_USER || '').trim().replace(/@naver\.com$/i, '');
  const pass = String(process.env.NAVER_IMAP_PASS || '').trim();
  const saRaw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!user || !pass) throw new Error('NAVER_IMAP_USER / NAVER_IMAP_PASS 시크릿이 비어 있습니다.');
  if (!saRaw) throw new Error('FIREBASE_SERVICE_ACCOUNT 시크릿이 비어 있습니다.');
  let sa;
  try { sa = JSON.parse(saRaw); } catch (e) { throw new Error('FIREBASE_SERVICE_ACCOUNT JSON 형식 오류'); }
  if (sa.type !== 'service_account' || sa.project_id !== PROJECT_ID) throw new Error('서비스 계정 키의 프로젝트가 다릅니다.');

  const runStartedAt = Date.now();
  const dryRun = envBool('DRY_RUN', false);
  const reprocess = envBool('REPROCESS', false);
  const sinceRaw = String(process.env.SINCE_DAYS || 'auto').trim().toLowerCase();
  const author = String(process.env.AUTHOR || '진세').trim() || '진세';
  const target = String(process.env.SCHEDULE_TARGET || 'family').trim();
  const pm = target.match(/^private:(jinse|jihye)$/);
  if (target !== 'family' && !pm) throw new Error(`SCHEDULE_TARGET 값 오류: family | private:jinse | private:jihye`);
  const schedulePath = pm ? `private_schedules/${pm[1]}` : 'family_schedules';
  const folders = String(process.env.NAVER_FOLDERS || 'INBOX').split(',').map((s) => s.trim()).filter(Boolean);
  const opt = {
    author,
    defaultMethod: String(process.env.DEFAULT_METHOD || '삼성카드').trim(),
    fx: await loadFx(),
    isPrivate: !!pm,
    reservationToLedger: envBool('RESERVATION_TO_LEDGER', false)
  };

  const { default: admin } = await import('firebase-admin');
  const { ImapFlow } = await import('imapflow');
  const { simpleParser } = await import('mailparser');

  admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: DB_URL });
  const db = admin.database();

  const processedSnap = await db.ref(`${STATE_PATH}/processed`).once('value');
  const processed = processedSnap.val() || {};

  // 조회 기간: 숫자 지정 또는 auto(마지막 실적재 이후 + 1일 여유, 최초 30일)
  let sinceDays;
  if (sinceRaw === 'auto' || sinceRaw === '') {
    const lastSnap = await db.ref(`${STATE_PATH}/last_real_run_at`).once('value');
    const lastAt = Number(lastSnap.val()) || 0;
    sinceDays = lastAt > 0 ? resolveAutoSinceDays(lastAt, Date.now()) : AUTO_FIRST_DAYS;
  } else {
    sinceDays = Math.min(Math.max(parseInt(sinceRaw, 10) || 3, 1), 90);
  }

  const counts = { scanned: 0, ad: 0, cancel: 0, statement: 0, shipping: 0, promo: 0, none: 0, skippedProcessed: 0, payment: 0, reservation: 0, parsedLedger: 0, parsedSchedule: 0, failed: 0 };
  const preview = [];
  const ledgerNew = [];
  const scheduleNew = [];
  const processedUpdates = {};

  const client = new ImapFlow({
    host: 'imap.naver.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
    socketTimeout: 60000
  });
  client.on('error', (err) => console.log(`::warning::IMAP 소켓 오류: ${err.code || err.message}`));

  try {
    await client.connect();
  } catch (e) {
    throw new Error(`네이버 IMAP 로그인 실패 (IMAP 사용 설정 / 애플리케이션 비밀번호 확인): ${e.responseText || e.code || e.message}`);
  }

  try {
    for (const folder of folders) {
      let lock;
      try {
        lock = await client.getMailboxLock(folder, { readOnly: true });
      } catch (e) {
        console.log(`::warning::메일함 열기 실패: ${folder}`);
        continue;
      }
      try {
        const since = new Date(Date.now() - sinceDays * 86400000);
        const found = await client.search({ since }, { uid: true });
        const uids = (Array.isArray(found) ? found : []).slice(-MAX_HEADERS);
        if (!uids.length) continue;

        const candidates = [];
        for await (const msg of client.fetch(uids, { uid: true, envelope: true }, { uid: true })) {
          counts.scanned++;
          const env = msg.envelope || {};
          const subject = env.subject || '';
          const from = (env.from && env.from[0]) || {};
          const kind = classify(subject);
          const srcId = shortHash(env.messageId || `${from.name || ''} <${from.address || ''}>|${norm(subject)}|${env.date ? new Date(env.date).toISOString() : ''}`);
          if (kind !== 'payment' && kind !== 'reservation') {
            counts[kind] = (counts[kind] || 0) + 1;
            continue;
          }
          if (!reprocess && processed[srcId]) { counts.skippedProcessed++; continue; }
          counts[kind]++;
          candidates.push({ uid: msg.uid, kind, srcId });
        }

        // fetch 반복 중 추가 명령 금지 → 후보만 모은 뒤 본문 다운로드
        for (const c of candidates.slice(0, MAX_DOWNLOADS)) {
          try {
            const full = await client.fetchOne(String(c.uid), { uid: true, source: true }, { uid: true });
            if (!full || !full.source) { counts.failed++; continue; }
            const parsed = await simpleParser(full.source, { skipImageLinks: true, skipTextToHtml: true });
            const fromV = (parsed.from && parsed.from.value && parsed.from.value[0]) || {};
            const text = (parsed.text && parsed.text.trim()) ? parsed.text : htmlToText(parsed.html || '');
            const r = parseMail({
              subject: parsed.subject || '',
              fromName: fromV.name || '',
              fromAddr: fromV.address || '',
              date: parsed.date || new Date(),
              text,
              messageId: parsed.messageId || '',
              srcId: c.srcId
            }, opt);
            if (r.ledger) { ledgerNew.push(r.ledger); counts.parsedLedger++; }
            if (r.schedule) { scheduleNew.push(r.schedule); counts.parsedSchedule++; }
            if (r.reason) counts.failed++;
            processedUpdates[r.srcId] = { t: Date.now(), k: r.ledger ? 'ledger' : (r.schedule ? 'schedule' : `fail:${r.reason || 'unknown'}`) };
            if (preview.length < 100) {
              preview.push({
                kind: r.kind,
                from: clip(fromV.address || '', 60),
                subject: clip(parsed.subject || '', 80),
                mailDate: r.mailYmd,
                ledger: r.ledger ? { amount: r.ledger.amount, place: r.ledger.place, category: r.ledger.category, method: r.ledger.method, needsReview: r.ledger.needsReview } : null,
                schedule: r.schedule ? { title: r.schedule.title, date: r.schedule.date, endDate: r.schedule.endDate, needsReview: r.schedule.needsReview } : null,
                reason: r.reason || null
              });
            }
          } catch (e) {
            counts.failed++;
            console.log(`::warning::메일 1건 파싱 실패 (${e.code || e.name})`);
          }
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }

  const writeStats = { ledger: null, schedule: null };
  if (!dryRun) {
    if (ledgerNew.length) {
      let stats = null;
      await db.ref(LEDGER_PATH).transaction((cur) => {
        const r = mergeItems(cur, ledgerNew, LEDGER_MAX, 'ledger');
        stats = r.stats;
        /* 앱(keyed)과 같은 id 키 객체로 저장 */
        return r.list.length ? Object.fromEntries(r.list.map((x) => [String(x.id), x])) : null;
      });
      writeStats.ledger = stats;
    }
    if (scheduleNew.length) {
      let stats = null;
      await db.ref(schedulePath).transaction((cur) => {
        const r = mergeItems(cur, scheduleNew, SCHEDULE_MAX, 'schedule');
        stats = r.stats;
        if (!r.list.length) return null;
        /* 공개 일정(family_schedules)은 앱(keyed)과 같은 id 키 객체, 개인 비공개 일정은 기존 배열 */
        return pm ? r.list : Object.fromEntries(r.list.map((x) => [String(x.id), x]));
      });
      writeStats.schedule = stats;
    }
    // 처리 이력 기록 + 오래된 이력 정리
    const cutoff = Date.now() - PROCESSED_TTL_DAYS * 86400000;
    for (const [k, v] of Object.entries(processed)) {
      if (!v || !v.t || v.t < cutoff) processedUpdates[k] = null;
    }
    if (Object.keys(processedUpdates).length) await db.ref(`${STATE_PATH}/processed`).update(processedUpdates);
    await db.ref(`${STATE_PATH}/last_real_run_at`).set(runStartedAt);
  }

  await db.ref(`${STATE_PATH}/last_run`).set({
    at: new Date().toISOString(),
    dryRun,
    sinceDays,
    schedulePath,
    counts,
    writeStats,
    preview
  });

  // Public 저장소: 건수만 출력
  console.log(`모드: ${dryRun ? 'DRY-RUN (앱 데이터 미변경)' : '실적재'} / 조회기간: ${sinceDays}일`);
  console.log(`스캔 ${counts.scanned} | 광고 ${counts.ad} · 프로모션 ${counts.promo} · 취소 ${counts.cancel} · 명세서 ${counts.statement} · 배송 ${counts.shipping} · 무관 ${counts.none}`);
  console.log(`결제 후보 ${counts.payment} → 가계부 파싱 ${counts.parsedLedger} | 예약 후보 ${counts.reservation} → 일정 파싱 ${counts.parsedSchedule} | 실패 ${counts.failed} | 기처리 ${counts.skippedProcessed}`);
  if (writeStats.ledger) console.log(`가계부 반영 ${writeStats.ledger.added} (중복 ${writeStats.ledger.dupSrc + writeStats.ledger.dupContent})`);
  if (writeStats.schedule) console.log(`일정 반영 ${writeStats.schedule.added} (중복 ${writeStats.schedule.dupSrc + writeStats.schedule.dupContent})`);
  console.log(`상세 결과: Firebase 콘솔 → ${STATE_PATH}/last_run`);

  await admin.app().delete();
}

/* ══════════════════════════════════════════════════
   7. 셀프 테스트 (의존성 없음, CI 선행 실행)
   ══════════════════════════════════════════════════ */
function selfTest() {
  const opt = { author: '진세', defaultMethod: '삼성카드', fx: { USD: 1400, JPY: 9.3, EUR: 1500 }, isPrivate: false, reservationToLedger: false };
  const d = new Date('2026-10-28T03:00:00Z');
  const cases = [
    { name: 'KO 쿠팡 결제', mail: { subject: '[쿠팡] 결제가 완료되었습니다', fromName: '쿠팡', fromAddr: 'no-reply@coupang.com', text: '주문번호 1234\n상품금액 35,000원\n할인 -3,000원\n배송비 0원\n총 결제금액 32,000원\n결제수단 삼성카드(1234)' },
      check: (r) => r.kind === 'payment' && r.ledger.amount === 32000 && r.ledger.method === '삼성카드' && r.ledger.place === '쿠팡' && r.ledger.date === '2026-10-28' && !r.ledger.needsReview },
    { name: 'KO 배민 결제(HTML)', mail: { subject: '[배달의민족] 주문이 완료되었습니다', fromName: '배달의민족', fromAddr: 'noreply@baemin.com', text: htmlToText('<table><tr><td>결제금액</td><td>18,500원</td></tr><tr><td>결제수단</td><td>카카오페이</td></tr></table>') },
      check: (r) => r.ledger && r.ledger.amount === 18500 && r.ledger.category === '외식' && r.ledger.method === '신용카드' && r.ledger.statusLiving === 'O' },
    { name: 'KO PG 메일 정리(상품명 분리)', mail: { subject: 'NHN KCP - 쿠팡(쿠페이)의 결제 내역입니다.', fromName: 'NHN KCP', fromAddr: 'no-reply@kcp.co.kr', text: '결제 완료\n상점명 : 쿠팡(쿠페이) 주문상품명 아토팜 탑투토 올인원워시 결제금액 7,250원\n총 결제금액 7,250원' },
      check: (r) => r.ledger && r.ledger.place === '쿠팡' && r.ledger.desc === '📧 아토팜 탑투토 올인원워시' && r.ledger.category === '생필품' && r.ledger.amount === 7250 },
    { name: 'KO 광고 제외', mail: { subject: '(광고) 쿠팡 결제 완료 시 추가 혜택', text: '결제금액 1,000원' }, check: (r) => r.kind === 'ad' && !r.ledger },
    { name: 'KO 명세서 제외', mail: { subject: '[삼성카드] 10월 이용대금 명세서', text: '청구금액 1,234,000원' }, check: (r) => r.kind === 'statement' && !r.ledger },
    { name: 'KO 취소 제외', mail: { subject: '[아고다] 예약이 취소되었습니다', text: '체크인 2026년 11월 20일' }, check: (r) => r.kind === 'cancel' && !r.schedule },
    { name: 'KO 프로모션 제외', mail: { subject: '지금 예약하면 30% 할인! 예약 확인하세요', text: '' }, check: (r) => r.kind === 'promo' },
    { name: 'JA Amazon 결제(엔)', mail: { subject: '【Amazon.co.jp】ご注文の確認', fromName: 'Amazon.co.jp', fromAddr: 'auto-confirm@amazon.co.jp', text: '注文番号: 250-123\n商品の小計: ￥3,000\n配送料: ￥280\n注文合計： ￥3,280\nお支払い方法: クレジットカード' },
      check: (r) => r.ledger && r.ledger.amount === Math.round(3280 * 9.3) && r.ledger.needsReview && /¥3,280/.test(r.ledger.desc) && r.ledger.method === '신용카드' },
    { name: 'EN Apple 영수증(달러)', mail: { subject: 'Your receipt from Apple.', fromName: 'Apple', fromAddr: 'no_reply@email.apple.com', text: 'iCloud+ 50GB Monthly\nSubtotal $0.90\nTax $0.09\nTOTAL $0.99' },
      check: (r) => r.ledger && r.ledger.amount === Math.round(0.99 * 1400) && r.ledger.category === '취미' },
    { name: 'KO 호텔 예약', mail: { subject: '[아고다] 예약이 확정되었습니다', fromName: 'Agoda', fromAddr: 'no-reply@agoda.com', text: '예약번호 98765\n체크인: 2026년 11월 20일 (금) 15:00 이후\n체크아웃: 2026년 11월 22일 (일) 11:00 이전\n총 결제금액 ₩320,000' },
      check: (r) => r.kind === 'reservation' && r.schedule.date === '2026-11-20' && r.schedule.endDate === '2026-11-22' && /^🏨 15:00/.test(r.schedule.title) && !r.ledger && !r.schedule.needsReview },
    { name: 'JA 레스토랑 예약(연도 없음)', mail: { subject: 'ご予約確認のお知らせ', fromName: '一休.com レストラン', fromAddr: 'info@ikyu.com', text: 'ご予約日時：11月7日(土) 19:00\n人数：2名' },
      check: (r) => r.schedule && r.schedule.date === '2026-11-07' && r.schedule.endDate === null && /^🍽️ 19:00/.test(r.schedule.title) },
    { name: 'EN 항공 왕복', mail: { subject: 'Booking confirmation - Flight to Tokyo', fromName: 'Korean Air', fromAddr: 'noreply@koreanair.com', text: 'Departure: Sat, 7 Nov 2026\n09:35 ICN → NRT\nReturn: Wed, 11 Nov 2026 18:20 NRT → ICN' },
      check: (r) => r.schedule && r.schedule.date === '2026-11-07' && r.schedule.endDate === '2026-11-11' && /^✈️ 09:35/.test(r.schedule.title) },
    { name: 'KO 공연 예매(오후 표기)', mail: { subject: '[인터파크] 예매가 완료되었습니다', fromName: '인터파크티켓', fromAddr: 'ticket@interpark.com', text: '관람일시: 2026.12.24 오후 7시 30분\n좌석: R석' },
      check: (r) => r.schedule && r.schedule.date === '2026-12-24' && /^🎫 19:30/.test(r.schedule.title) },
    { name: '연말 연도 넘김 추론', mail: { subject: 'ご予約確認', text: 'ご来店日 1月3日 12:00', date: new Date('2026-12-20T03:00:00Z') },
      check: (r) => r.schedule && r.schedule.date === '2027-01-03' },
    { name: '테마파크 예약 아이콘(본문 탑승 단어 무시)', mail: { subject: '[에버랜드] 스마트예약 완료 안내', fromName: '에버랜드', fromAddr: 'noreply@everland.com', text: '이용일: 2026-11-15\n어트랙션 탑승 시간을 확인하세요' },
      check: (r) => r.schedule && r.schedule.date === '2026-11-15' && /^🎫/.test(r.schedule.title) },
    { name: '배송 안내 제외', mail: { subject: 'Your order has shipped', text: 'Order total $10' }, check: (r) => r.kind === 'shipping' && !r.ledger }
  ];

  let fail = 0;
  for (const c of cases) {
    const r = parseMail({ date: d, messageId: c.name, fromName: '', fromAddr: '', ...c.mail }, opt);
    let ok = false;
    try { ok = !!c.check(r); } catch (e) { ok = false; }
    if (!ok) {
      fail++;
      console.log(`❌ ${c.name}\n   ${JSON.stringify({ kind: r.kind, ledger: r.ledger, schedule: r.schedule, reason: r.reason })}`);
    } else {
      console.log(`✅ ${c.name}`);
    }
  }

  // 병합 로직
  const cur = [{ id: 1761600000000, date: '2026-10-28', amount: 32000, desc: '수기 입력' }];
  const m1 = mergeItems(cur, [
    { id: 1761600000000, date: '2026-10-28', amount: 32000, srcId: 'a' },
    { id: 1761600000000, date: '2026-10-28', amount: 18500, srcId: 'b' },
    { id: 1761600000500, date: '2026-10-28', amount: 18500, srcId: 'b' }
  ], 2000, 'ledger');
  const m1ok = m1.stats.added === 1 && m1.stats.dupContent === 1 && m1.stats.dupSrc === 1
    && m1.list.length === 2 && new Set(m1.list.map((x) => x.id)).size === 2 && Array.isArray(m1.list);
  console.log(`${m1ok ? '✅' : '❌'} 병합: 내용중복/ID충돌/srcId중복 처리`);
  if (!m1ok) fail++;

  // 쿠팡 주문 메일 + KICC 결제 메일 (같은 결제 1건, 2026-12-19 21:23)
  const row = (n, u, q, t) => `<tr><td>${n}</td><td>${u}원</td><td>${q}</td><td>${t}원</td><td>쿠팡(주)</td></tr>`;
  const cpHtml = '<p>구매하신 내역을 확인해 주세요!</p><table><tr><td>구매 상세내역</td><td>쿠팡가</td><td>수량</td><td>구매금액</td><td>판매자</td></tr>'
    + row('상하목장 베이비 유기농 요거트 딸기 바나나, 85g, 4개', '4,400', 1, '4,400')
    + row('국내산 가지, 1개, 1개입', '1,750', 1, '1,750')
    + row('상하농원 동물복지 유정란, 15구, 1개', '10,770', 1, '10,770')
    + row('국내산 애호박, 1개입, 1개', '2,930', 1, '2,930')
    + '</table><h3>결제 정보</h3><table><tr><td>상품 가격</td><td>19,850원</td></tr><tr><td>배송비</td><td>0원</td></tr><tr><td>토스뱅크카드쿠페이(카드) / 일시불</td><td>19,850원</td></tr><tr><td>총 결제금액</td><td>19,850원</td></tr></table>';
  const kiccHtml = '<p>김*세님, 쿠팡(주)에서 2026/12/19 21:23에 결제하신 내역입니다.</p><table><tr><td>구매자명</td><td>김*세님</td></tr><tr><td>상품명</td><td>상하목장 베이비 유기농 요거트 딸기 바나</td></tr><tr><td>결제일시</td><td>2026/12/19 21:23</td></tr><tr><td>결제수단</td><td>신용카드</td></tr><tr><td>승인번호</td><td>09202102</td></tr><tr><td>결제기관</td><td>하나카드</td></tr><tr><td>상품금액</td><td>19,850원</td></tr><tr><td>할부개월</td><td>0</td></tr></table><h4>상점정보</h4><table><tr><td>상호</td><td>쿠팡(주)</td></tr></table>';
  const cpMail = { subject: '[쿠팡] 김*세님 주문하신 내역을 확인해주세요.', fromName: '쿠팡', fromAddr: 'noreply@e.coupang.com', text: htmlToText(cpHtml), date: new Date('2026-12-19T21:23:30+09:00'), messageId: 'cp-1' };
  const kiMail = { subject: '김*세님, 쿠팡(주)에서 [신용카드]결제하신 내역입니다.', fromName: '한국정보통신 KICC', fromAddr: 'easypay_noreply@kicc.co.kr', text: htmlToText(kiccHtml), date: new Date('2026-12-19T21:28:10+09:00'), messageId: 'ki-1' };
  const cp = parseMail(cpMail, opt);
  const ki = parseMail(kiMail, opt);
  const cpok = cp.kind === 'payment' && cp.ledger && cp.ledger.amount === 19850 && cp.ledger.place === '쿠팡' && cp.ledger.method === '토스'
    && Array.isArray(cp.ledger.items) && cp.ledger.items.length === 4 && cp.ledger.items[2].total === 10770
    && cp.ledger.desc === '📧 상하목장 베이비 유기농 요거트 딸기 바나나 외 3건' && !cp.ledger.needsReview && cp.ledger.category === '식비' && cp.ledger.date === '2026-12-19';
  console.log(`${cpok ? '✅' : '❌'} 쿠팡 주문 메일: 품목 4건·총액·토스·식비`);
  if (!cpok) { fail++; console.log(`   ${JSON.stringify({ kind: cp.kind, ledger: cp.ledger, reason: cp.reason })}`); }
  const kiok = ki.kind === 'payment' && ki.ledger && ki.ledger.amount === 19850 && ki.ledger.place === '쿠팡' && ki.ledger.method === '토스'
    && ki.ledger.approvalNo === '09202102' && ki.ledger.paidAt === Date.parse('2026-12-19T21:23:00+09:00') && !ki.ledger.needsReview && !ki.ledger.items;
  console.log(`${kiok ? '✅' : '❌'} KICC 결제 메일: 쿠팡·토스·승인번호·결제시각`);
  if (!kiok) { fail++; console.log(`   ${JSON.stringify({ kind: ki.kind, ledger: ki.ledger, reason: ki.reason })}`); }
  if (cp.ledger && ki.ledger) {
    const A = mergeItems([], [{ ...cp.ledger }, { ...ki.ledger }], 2000, 'ledger');
    const aok = A.list.length === 1 && A.stats.added === 1 && A.stats.dupContent === 1 && A.list[0].items.length === 4 && A.list[0].approvalNo === '09202102';
    console.log(`${aok ? '✅' : '❌'} 병합: 쿠팡 메일 → KICC 메일 (1건, 품목+승인번호)`);
    if (!aok) { fail++; console.log(`   ${JSON.stringify(A)}`); }
    const B = mergeItems([], [{ ...ki.ledger }, { ...cp.ledger }], 2000, 'ledger');
    const bok = B.list.length === 1 && B.list[0].items && B.list[0].items.length === 4 && B.list[0].approvalNo === '09202102' && B.list[0].desc === cp.ledger.desc && B.list[0].method === '토스';
    console.log(`${bok ? '✅' : '❌'} 병합: KICC 메일 → 쿠팡 메일 (순서 무관, 품목 보강)`);
    if (!bok) { fail++; console.log(`   ${JSON.stringify(B)}`); }
    const C = mergeItems(A.list, [{ ...cp.ledger }, { ...ki.ledger }], 2000, 'ledger');
    const cok = C.list.length === 1 && C.stats.added === 0;
    console.log(`${cok ? '✅' : '❌'} 병합: 같은 메일 재실행 시 추가 0건`);
    if (!cok) { fail++; console.log(`   ${JSON.stringify(C.stats)}`); }
    const other = { ...ki.ledger, srcId: 'other', place: '컬리', id: 1 };
    const later = { ...ki.ledger, srcId: 'later', paidAt: ki.ledger.paidAt + 3 * 3600000, id: 2 };
    const D = mergeItems([], [{ ...cp.ledger }, other, later], 2000, 'ledger');
    const dok = D.list.length === 3;
    console.log(`${dok ? '✅' : '❌'} 병합: 같은 날 같은 금액이어도 다른 사용처·3시간 뒤 결제는 별건`);
    if (!dok) { fail++; console.log(`   ${JSON.stringify(D.stats)}`); }
  }
  const sumBad = parseMail({ ...cpMail, text: htmlToText(cpHtml.replace('10,770원</td><td>1</td><td>10,770원', '10,770원</td><td>1</td><td>10,770원').replace('2,930원</td><td>1</td><td>2,930원', '2,930원</td><td>1</td><td>2,930원').replace('<td>19,850원</td></tr><tr><td>배송비', '<td>20,850원</td></tr><tr><td>배송비').replace('총 결제금액</td><td>19,850원', '총 결제금액</td><td>20,850원')), messageId: 'cp-bad' }, opt);
  const sbok = sumBad.ledger && sumBad.ledger.amount === 20850 && sumBad.ledger.needsReview === true && /❓/.test(sumBad.ledger.desc);
  console.log(`${sbok ? '✅' : '❌'} 품목 합계와 총액이 다르면 확인 필요(❓)`);
  if (!sbok) fail++;
  const ship = parseMail({ ...cpMail, text: htmlToText(cpHtml.replace('<td>배송비</td><td>0원</td>', '<td>배송비</td><td>3,000원</td>').replace('총 결제금액</td><td>19,850원', '총 결제금액</td><td>22,850원')), messageId: 'cp-ship' }, opt);
  const shok = ship.ledger && ship.ledger.amount === 22850 && ship.ledger.needsReview === false;
  console.log(`${shok ? '✅' : '❌'} 배송비 포함 총액은 정상 처리`);
  if (!shok) fail++;
  const nonCoupang = parseMail({ ...kiMail, subject: '김*세님, 컬리(주)에서 [신용카드]결제하신 내역입니다.', text: kiMail.text.replace(/쿠팡\(주\)/g, '컬리(주)'), messageId: 'ki-2' }, opt);
  const ncok = nonCoupang.ledger && nonCoupang.ledger.place === '컬리' && nonCoupang.ledger.method === '신용카드';
  console.log(`${ncok ? '✅' : '❌'} 쿠팡 외 결제의 하나카드는 기존 규칙(신용카드) 유지`);
  if (!ncok) { fail++; console.log(`   ${JSON.stringify(nonCoupang.ledger)}`); }

  // auto 조회 기간
  const D = 86400000;
  const n0 = Date.UTC(2026, 9, 29);
  const aok = resolveAutoSinceDays(n0 - 3600000, n0) === 3
    && resolveAutoSinceDays(n0 - 10 * D, n0) === 11
    && resolveAutoSinceDays(n0 - 400 * D, n0) === 90
    && resolveAutoSinceDays(n0 + D, n0) === 3;
  console.log(`${aok ? '✅' : '❌'} auto 조회 기간 계산`);
  if (!aok) fail++;
  const m2 = mergeItems({ k1: { id: 5, date: '2026-11-01', title: 'A' } }, [{ id: 9, date: '2026-11-01', title: 'B', srcId: 'z' }], 1, 'schedule');
  const m2ok = m2.list.length === 1 && m2.list[0].id === 9;
  console.log(`${m2ok ? '✅' : '❌'} 병합: 객체형 원본 정규화 + 최대 건수 제한`);
  if (!m2ok) fail++;

  console.log(fail ? `\n셀프테스트 실패 ${fail}건` : '\n셀프테스트 전체 통과');
  return fail === 0;
}

export { classify, parseMail, mergeItems, findDates, findAmount, htmlToText };

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--self-test')) {
    process.exit(selfTest() ? 0 : 1);
  } else {
    main().then(() => process.exit(0)).catch((e) => {
      console.log(`::error::${e.message}`);
      process.exit(1);
    });
  }
}
