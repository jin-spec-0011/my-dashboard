// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: orange; icon-glyph: receipt;
/**
 * GOGO 스마트 매니저 — 가계부 자동 수집 (Scriptable) · 1단계: 수집 + 1차 정제
 * - iOS 단축어 문자/메일 자동화 → "Run Script"(Run In App 끔), Parameter 또는 Texts 에 본문 전달
 * - 하는 일: 결제 문자 판별 → 개인정보 마스킹 → 금액·일시·결제수단 추출 → 기기 수집함에 저장
 * - 외화 승인: 승인일 환율(api.frankfurter.dev)로 원화 환산, "추정" 표시. 통화·날짜만 전송
 *   (카드사 적용 환율·해외 이용 수수료 미반영 → 실제 청구액과 다를 수 있음)
 * - 하지 않는 일: 문자 내용 전송, Gemini 호출, 가계부(family_ledger) 기록 (2·3단계)
 * - 저장 파일: Scriptable 로컬 gogo-ledger-inbox.json (원문은 저장하지 않고 마스킹본만 보관)
 * - 앱 안에서 실행: 붙여넣기 시험 · 수집함 확인 · 마스킹 샘플 복사 · 비우기
 */

const INBOX_FILE = 'gogo-ledger-inbox.json';
const INBOX_MAX = 200;
const FX_URL = 'https://api.frankfurter.dev/v2/rate';
const FOREIGN_CODES = 'USD|JPY|EUR|CNY|MXN|GBP|AUD|CAD|HKD|SGD|THB|VND|TWD|PHP|CHF|NZD|TRY|INR|IDR|MYR|BRL';
const TITLE = 'GOGO 가계부';

/* 단축어에서 값이 들어왔으면 true → 창(Alert) 대신 알림 사용 */
let FROM_SHORTCUT = false;
function interactive() { return config.runsInApp && !FROM_SHORTCUT; }

/* ── 공통 ─────────────────────────────────────────── */
function z2(n) { return String(n).padStart(2, '0'); }
function kstParts(ms) {
  const k = new Date(ms + 9 * 3600000);
  return { y: k.getUTCFullYear(), mo: k.getUTCMonth() + 1, d: k.getUTCDate(), h: k.getUTCHours(), mi: k.getUTCMinutes() };
}
/* FNV-1a 32bit 2회 → 16자리 hex (중복 판정용 식별자) */
function hashText(text) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
function normalizeText(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
    .replace(/\[Web발신\]/gi, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 1000);
}

/* ── 판별 ─────────────────────────────────────────── */
function classify(text) {
  if (/인증\s*번호|인증\s*코드|비밀번호|OTP/i.test(text)) return { skip: '인증 문자' };
  if (/\(광고\)|수신\s*거부|무료\s*거부/.test(text)) return { skip: '광고 문자' };
  if (/결제\s*예정|청구\s*(금액|서|예정)|이용\s*대금|명세서|납부\s*안내/.test(text)) return { skip: '청구·예정 안내' };
  if (/거절|실패|한도\s*초과|잔액\s*부족/.test(text)) return { skip: '거절·실패 안내' };
  if (/입금/.test(text) && !/승인|출금|결제/.test(text)) return { skip: '입금 안내' };
  if (/취소/.test(text) && /승인|결제|[\d,]+\s*원/.test(text)) return { type: 'cancel' };
  if (/승인|결제|출금|자동\s*이체|이체|일시불|할부/.test(text)) return { type: 'approve' };
  return { skip: '결제 문구 없음' };
}

/* ── 마스킹 ───────────────────────────────────────── */
const BALANCE_PATTERN = /(누적|잔액|잔여|총\s*이용|이용\s*가능|한도|포인트)\s*(금액|액)?\s*[:：]?\s*-?[\d,]+\s*(원|P|점)?/gi;

function maskText(text) {
  return text
    .replace(/https?:\/\/\S+/gi, '[링크]')
    .replace(BALANCE_PATTERN, '$1 ***')
    .replace(/01[016789][-\s]?\d{3,4}[-\s]?\d{4}/g, '[전화]')
    .replace(/(삼성|신한|국민|KB|현대|롯데|하나|우리|농협|NH|BC|비씨|카카오|토스)(카드|뱅크|은행)?\s*[([]?\d{4}[)\]]?(?=\D|$)/g, '$1$2****')
    .replace(/\(\d{3,4}\)/g, '(****)')
    .replace(/[\d*]{2,}(?:-[\d*]{2,}){1,4}/g, '[번호]')
    .replace(/\d{9,}/g, '[번호]')
    .replace(/(^|[^가-힣])[가-힣]\*[가-힣]{1,3}(님)?/g, '$1[이름]')
    .replace(/[가-힣]{2,4}\s?님/g, '[이름]');
}

/* ── 추출 ─────────────────────────────────────────── */
function foreignPattern(flags) {
  return new RegExp(`(?:^|[^A-Za-z])(${FOREIGN_CODES}|US\\$|\\$)\\s*(\\d[\\d,]*(?:\\.\\d{1,2})?)`, flags);
}
function extractForeign(text) {
  const m = String(text || '').match(foreignPattern('i'));
  if (!m) return null;
  const value = Number(m[2].replace(/,/g, ''));
  if (!(value > 0) || !isFinite(value)) return null;
  const code = m[1].toUpperCase();
  return { currency: code.includes('$') ? 'USD' : code, value };
}

/* 원화 금액. 외화 표기는 지우고 "원" 금액만 읽음 */
function extractAmount(text) {
  const body = text.replace(BALANCE_PATTERN, ' ').replace(foreignPattern('gi'), ' ');
  let m = body.match(/(?:^|[^\d,])(\d{1,3}(?:,\d{3})+|\d+)\s*원/);
  if (!m) m = body.match(/(?:승인|결제|출금|이체)(?:\s*취소)?\s*(?:금액)?\s*[:：]?\s*(\d{1,3}(?:,\d{3})+)/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isSafeInteger(n) && n > 0 && n <= 100000000 ? n : null;
}

/* 문자에 일시가 없으면 수신 시각 사용 (estimated: true) */
function extractDateTime(text, nowMs) {
  const now = kstParts(nowMs);
  const m = text.match(/(?:^|[^\d])(\d{1,2})\s*(?:\/|월\s*)(\d{1,2})일?(?:\s*\([일월화수목금토]\))?\s+(\d{1,2}):(\d{2})/);
  if (m) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    const h = Number(m[3]);
    const mi = Number(m[4]);
    const valid = (y) => {
      const t = new Date(Date.UTC(y, mo - 1, d, h, mi));
      return mo >= 1 && mo <= 12 && h < 24 && mi < 60 && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
    };
    let y = now.y;
    if (Date.UTC(y, mo - 1, d, h, mi) - 9 * 3600000 > nowMs + 86400000) y -= 1;
    if (valid(y)) return { date: `${y}-${z2(mo)}-${z2(d)}`, time: `${z2(h)}:${z2(mi)}`, estimated: false };
  }
  return { date: `${now.y}-${z2(now.mo)}-${z2(now.d)}`, time: `${z2(now.h)}:${z2(now.mi)}`, estimated: true };
}

function extractMethod(text) {
  if (/청주\s*(페이|사랑)/.test(text)) return '청주페이';
  if (/토스|toss/i.test(text)) return '토스';
  if (/삼성/.test(text)) return '삼성카드';
  if (/자동\s*(이체|납부)/.test(text)) return '자동이체';
  if (/카드|승인|일시불|할부/.test(text)) return '신용카드';
  if (/출금|이체/.test(text)) return '계좌이체';
  return '';
}

function extractInstallment(text) {
  const m = text.match(/(?:할부\s*(\d{1,2})\s*개월|(\d{1,2})\s*개월\s*(?:할부)?)/);
  const n = m ? Number(m[1] || m[2]) : 0;
  return n >= 2 && n <= 36 ? n : 0;
}

/* 원문 → 수집 레코드. 저장 대상이 아니면 { ok:false, reason } */
function parsePayment(raw, nowMs) {
  const text = normalizeText(raw);
  if (!text) return { ok: false, reason: '빈 입력' };
  const kind = classify(text);
  if (kind.skip) return { ok: false, reason: kind.skip };

  const when = extractDateTime(text, nowMs);
  const amount = extractAmount(text);
  const foreign = amount === null ? extractForeign(text) : null;
  const record = {
    /* 문자에 일시가 없으면 수신 분까지 포함 → 같은 금액의 별도 결제를 중복 처리하지 않음 */
    srcId: hashText(when.estimated ? `${text}|${when.date} ${when.time}` : text),
    type: kind.type,
    date: when.date,
    time: when.time,
    dateEstimated: when.estimated,
    amount,
    method: extractMethod(text),
    installment: extractInstallment(text),
    masked: maskText(text),
    foreign,
    amountEstimated: false,
    status: amount !== null ? 'collected' : (foreign ? 'pending_fx' : 'unparsed'),
    receivedAt: nowMs
  };
  return { ok: true, record };
}

/* ── 외화 환산 ────────────────────────────────────── */
async function fetchRate(currency, date) {
  for (const query of [`?date=${date}`, '']) {
    try {
      const req = new Request(`${FX_URL}/${currency}/KRW${query}`);
      req.timeoutInterval = 8;
      const res = await req.loadJSON();
      const rate = res ? Number(res.rate) : NaN;
      if (rate > 0 && isFinite(rate)) return { rate, rateDate: res.date || date };
    } catch (e) {
      console.warn(`환율 조회 실패: ${e.message}`);
    }
  }
  return null;
}
async function applyRate(record) {
  const found = await fetchRate(record.foreign.currency, record.date);
  if (!found) return false;
  record.amount = Math.round(record.foreign.value * found.rate);
  record.rate = found.rate;
  record.rateDate = found.rateDate;
  record.amountEstimated = true;
  record.status = 'collected';
  return true;
}
/* 환산 대기 건(이전 버전에서 금액 미확인으로 남은 외화 건 포함) 재처리 */
async function convertPending() {
  const inbox = readInbox();
  let changed = false;
  for (const r of inbox) {
    if (r.status === 'unparsed' && !r.foreign) {
      const foreign = extractForeign(r.masked);
      if (foreign) { r.foreign = foreign; r.status = 'pending_fx'; changed = true; }
    }
    if (r.status === 'pending_fx' && r.foreign && await applyRate(r)) changed = true;
  }
  if (changed) writeInbox(inbox);
  return inbox;
}

/* ── 수집함 ───────────────────────────────────────── */
function inboxPath() {
  const fm = FileManager.local();
  return fm.joinPath(fm.documentsDirectory(), INBOX_FILE);
}
function readInbox() {
  const fm = FileManager.local();
  const p = inboxPath();
  if (!fm.fileExists(p)) return [];
  try {
    const arr = JSON.parse(fm.readString(p) || '[]');
    if (!Array.isArray(arr)) throw new Error('형식 오류');
    return arr.filter((r) => r && r.srcId);
  } catch (e) {
    /* 손상 파일은 덮어쓰지 않고 따로 보관 */
    fm.writeString(`${p}.broken-${Date.now()}`, fm.readString(p) || '');
    console.warn(`수집함 손상 → 백업 후 새로 시작: ${e.message}`);
    return [];
  }
}
function writeInbox(list) {
  FileManager.local().writeString(inboxPath(), JSON.stringify(list.slice(-INBOX_MAX)));
}
function collect(raw, nowMs) {
  const parsed = parsePayment(raw, nowMs);
  if (!parsed.ok) return { saved: false, message: `⏭ 건너뜀 (${parsed.reason})`, silent: true };
  const r = parsed.record;
  const inbox = readInbox();
  if (inbox.some((x) => x.srcId === r.srcId)) return { saved: false, message: '⏭ 이미 수집한 문자', silent: true };
  inbox.push(r);
  writeInbox(inbox);
  return { saved: true, srcId: r.srcId, message: describe(r), silent: false };
}
async function collectAndConvert(raw, nowMs) {
  const result = collect(raw, nowMs);
  const inbox = await convertPending();
  const saved = result.saved ? inbox.find((x) => x.srcId === result.srcId) : null;
  if (saved) result.message = describe(saved);
  return result;
}
function describe(r) {
  const foreignText = r.foreign ? `${r.foreign.currency} ${r.foreign.value.toLocaleString('en-US')}` : '';
  if (r.status === 'pending_fx') return `⏳ ${foreignText} 환율 조회 대기 (${r.date} ${r.time}) — 다음 실행 때 재시도`;
  if (r.status === 'unparsed') return `⚠️ 금액을 읽지 못해 형식 확인용으로 보관 (${r.date} ${r.time})`;
  const head = r.type === 'cancel' ? '↩️ 취소 수집' : '📥 수집';
  const amountText = r.amountEstimated ? `약 ${r.amount.toLocaleString('ko-KR')}원(추정, ${foreignText})` : `${r.amount.toLocaleString('ko-KR')}원`;
  return `${head} ${amountText} · ${r.method || '수단 미상'} · ${r.date.slice(5)} ${r.time}${r.dateEstimated ? '(수신 시각)' : ''}`;
}

/* ── 입력 ─────────────────────────────────────────── */
function collectInputText() {
  const out = [];
  const push = (v, depth) => {
    if (v === undefined || v === null || depth > 3) return;
    if (Array.isArray(v)) { v.forEach((x) => push(x, depth + 1)); return; }
    if (typeof v === 'string') { if (v.trim()) out.push(v.trim()); return; }
    if (typeof v === 'object') push(v.text || v.body || v.content, depth + 1);
  };
  push(args.shortcutParameter, 0);
  if (!out.length) push(args.plainTexts, 0);
  return out.join('\n');
}

/* ── 앱 안 메뉴 ───────────────────────────────────── */
async function show(title, message) {
  const a = new Alert();
  a.title = title;
  a.message = message;
  a.addAction('확인');
  await a.present();
}

async function appMenu() {
  const inbox = await convertPending();
  const menu = new Alert();
  menu.title = `${TITLE} 수집함 (${inbox.length}건)`;
  menu.addAction('클립보드 문자로 시험 (저장 안 함)');
  menu.addAction('클립보드 문자 수집');
  menu.addAction('최근 10건 보기');
  menu.addAction('마스킹 샘플 복사 (최근 10건)');
  menu.addDestructiveAction('수집함 비우기');
  menu.addCancelAction('닫기');
  const idx = await menu.presentSheet();
  if (idx === -1) return '닫음';

  if (idx === 0 || idx === 1) {
    const clip = Pasteboard.pasteString() || '';
    let message;
    if (idx === 0) {
      const p = parsePayment(clip, Date.now());
      if (p.ok && p.record.status === 'pending_fx') await applyRate(p.record);
      message = p.ok ? `${describe(p.record)}\n\n${p.record.masked}` : `건너뜀: ${p.reason}`;
    } else {
      message = (await collectAndConvert(clip, Date.now())).message;
    }
    await show('결과', message);
    return message;
  }
  if (idx === 2) {
    const text = inbox.slice(-10).reverse().map(describe).join('\n') || '수집한 문자가 없습니다.';
    await show('최근 10건', text);
    return text;
  }
  if (idx === 3) {
    const text = inbox.slice(-10).map((r, i) => `--- ${i + 1} ---\n${r.masked}`).join('\n');
    if (!text) { await show('샘플', '수집한 문자가 없습니다.'); return '샘플 없음'; }
    Pasteboard.copyString(text);
    await show('복사 완료', '붙여넣기 전에 이름·번호가 남아 있지 않은지 확인하세요.');
    return '샘플 복사';
  }
  const confirm = new Alert();
  confirm.title = '수집함 비우기';
  confirm.message = `${inbox.length}건을 삭제합니다. 복구할 수 없습니다.`;
  confirm.addDestructiveAction('삭제');
  confirm.addCancelAction('취소');
  if (await confirm.presentAlert() === -1) return '취소';
  writeInbox([]);
  return '수집함을 비웠습니다.';
}

async function notify(body) {
  try {
    const n = new Notification();
    n.title = TITLE;
    n.body = body;
    await n.schedule();
  } catch (e) {
    console.warn(`알림 실패: ${e.message}`);
  }
}

/* ── 실행 ─────────────────────────────────────────── */
async function main() {
  const raw = collectInputText();
  FROM_SHORTCUT = Boolean(raw) || config.runsInApp === false;
  if (!raw && interactive()) return { message: await appMenu(), silent: true };
  if (!raw) return { message: '⚠️ 단축어에서 문자 내용이 전달되지 않았습니다.', silent: false };
  return collectAndConvert(raw, Date.now());
}

if (typeof config !== 'undefined') {
  let result;
  try {
    result = await main();
  } catch (e) {
    result = { message: `⚠️ 수집 실패: ${e.message}`, silent: false };
  }
  console.log(result.message);
  if (!result.silent) await notify(result.message);
  Script.setShortcutOutput(result.message);
  Script.complete();
}
