// Nakrutka (soxta ovoz) auditi: bazadagi ma’lumotlar bo‘yicha shubhali belgilarni topadi.
// Hech bir belgi alohida isbot emas — bir nechta belgi bir joyga to‘planganiga qaraladi.

const TZ = () => process.env.TZ_NAME || 'Asia/Tashkent';

// Sozlamalar
export const AUDIT = {
  burstWindow: 10 * 60 * 1000, // «to‘lqin»: 10 daqiqa ichida
  burstMin: 10, // ... bitta variantga kamida 10 ta ovoz
  burstShare: 0.8, // ... va shu oynadagi ovozlarning 80%+ i shu variantga
  clusterGap: 20000, // ID lari shuncha yaqin — akkauntlar deyarli bir vaqtda ochilgan
  clusterMin: 3, // ... va kamida 3 tasi bir variantga ovoz bergan
  nameDupMin: 3, // bir xil ism bir variantda 3+ marta
  quickLeave: 60 * 60 * 1000, // ovoz berib 1 soat ichida kanaldan chiqib ketgan
  nightFrom: 1, // tungi soatlar (mahalliy vaqt): 01:00–05:59
  nightTo: 6,
  suspectScore: 3.5, // shu ball va undan yuqori — shubhali ovoz (masalan, to‘lqin + tun + username yo‘q = 3 — hali emas)
};

// Belgilar va ularning og‘irligi
export const FLAGS = {
  cluster: { w: 3, t: 'akkaunti boshqalar bilan bir vaqtda ochilgan (ID lar ketma-ket)' },
  burst: { w: 2, t: 'qisqa vaqtda bitta variantga to‘lqin bo‘lib kelgan ovoz' },
  namedup: { w: 2, t: 'shu variantda bir xil ism takrorlangan' },
  quickleave: { w: 2, t: 'ovoz berib tez kanaldan chiqib ketgan' },
  notmember: { w: 1.5, t: 'tekshirilgan kanalga a’zo emas' },
  newest: { w: 1, t: 'eng yangi ochilgan akkauntlardan (ID bo‘yicha eng yuqori 10%)' },
  oddname: { w: 1, t: 'g‘ayrioddiy ism (harfsiz, raqamli yoki juda qisqa)' },
  gone: { w: 1, t: 'akkaunt topilmadi (o‘chirilgan bo‘lishi mumkin)' },
  night: { w: 0.5, t: 'tungi soatlarda (01:00–06:00) ovoz bergan' },
  nouser: { w: 0.5, t: 'username yo‘q' },
};

// Saralangan massivda binar qidiruv
const lower = (a, x) => {
  let l = 0,
    h = a.length;
  while (l < h) {
    const m = (l + h) >> 1;
    if (a[m] < x) l = m + 1;
    else h = m;
  }
  return l;
};
const upper = (a, x) => {
  let l = 0,
    h = a.length;
  while (l < h) {
    const m = (l + h) >> 1;
    if (a[m] <= x) l = m + 1;
    else h = m;
  }
  return l;
};

const hourOf = (ts) =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ(), hour: '2-digit', hourCycle: 'h23' }).format(new Date(ts)));

const normName = (n) =>
  String(n || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function oddName(n) {
  const s = String(n || '').trim();
  if (!s || /^ID \d+$/.test(s)) return false; // ismi umuman ma’lum emas — bu belgi emas
  const letters = (s.match(/\p{L}/gu) || []).length;
  const digits = (s.match(/\d/g) || []).length;
  return letters === 0 || digits >= 3 || letters <= 2;
}

/**
 * @param poll   so‘rovnoma
 * @param voters [{id, o, n, u, t, f}] — hozirgi ovozlar
 * @param left   kanaldan chiqish jurnali [{id, o, vt, t, type}]
 * @param paperLog qog‘oz ovozlar tarixi [{t, by, name, ch:[[i, from, to]]}]
 * @param notMember uid → [kanallar] — tekshirilgan kanalga a’zo bo‘lmaganlar
 */
export function analyzePoll(poll, voters, left = [], paperLog = [], notMember = new Map()) {
  const n = poll.options.length;
  const flags = new Map(voters.map((v) => [String(v.id), new Set()]));
  const add = (id, f) => flags.get(String(id))?.add(f);

  // 1) ID klasterlari: ID lari juda yaqin (bir vaqtda ochilgan) va bir variantga ovoz bergan akkauntlar
  const clusters = [];
  for (let o = 0; o < n; o++) {
    const ids = voters
      .filter((v) => v.o === o)
      .map((v) => Number(v.id))
      .sort((a, b) => a - b);
    let cur = [];
    const flush = () => {
      if (cur.length >= AUDIT.clusterMin) {
        clusters.push({ o, ids: [...cur] });
        for (const id of cur) add(id, 'cluster');
      }
    };
    for (const id of ids) {
      if (cur.length && id - cur[cur.length - 1] > AUDIT.clusterGap) {
        flush();
        cur = [];
      }
      cur.push(id);
    }
    flush();
  }
  clusters.sort((a, b) => b.ids.length - a.ids.length);

  // 2) To‘lqinlar: 10 daqiqada bitta variantga ko‘p ovoz (va shu paytdagi ovozlarning aksariyati)
  const timed = voters.filter((v) => v.t).sort((a, b) => a.t - b.t);
  const times = timed.map((v) => v.t);
  const countIn = (from, to) => upper(times, to) - lower(times, from);
  const bursts = [];
  for (let o = 0; o < n; o++) {
    const mine = timed.filter((v) => v.o === o);
    const marked = new Set();
    const spans = [];
    for (let i = 0, j = 0; i < mine.length; i++) {
      if (j < i) j = i;
      while (j + 1 < mine.length && mine[j + 1].t - mine[i].t <= AUDIT.burstWindow) j++;
      const cnt = j - i + 1;
      if (cnt >= AUDIT.burstMin && cnt / countIn(mine[i].t, mine[j].t) >= AUDIT.burstShare) {
        for (let k = i; k <= j; k++) marked.add(k);
        const last = spans[spans.length - 1];
        if (last && i <= last.j) last.j = Math.max(last.j, j);
        else spans.push({ i, j });
      }
    }
    for (const { i, j } of spans) {
      const from = mine[i].t,
        to = mine[j].t;
      bursts.push({ o, from, to, count: j - i + 1, all: countIn(from, to) });
    }
    for (const k of marked) add(mine[k].id, 'burst');
  }
  bursts.sort((a, b) => b.count - a.count);

  // 3) Eng yangi akkauntlar (ID bo‘yicha yuqori 10%)
  const sortedIds = voters.map((v) => Number(v.id)).sort((a, b) => a - b);
  const p90 = sortedIds.length >= 20 ? sortedIds[Math.floor(sortedIds.length * 0.9)] : Infinity;

  // 4) Bir xil ismlar (variant ichida)
  const dupNames = [];
  for (let o = 0; o < n; o++) {
    const byName = new Map();
    for (const v of voters.filter((x) => x.o === o)) {
      const k = normName(v.n);
      if (!k || /^id \d+$/.test(k)) continue;
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(v.id);
    }
    for (const [name, ids] of byName) {
      if (ids.length >= AUDIT.nameDupMin) {
        dupNames.push({ o, name, ids });
        for (const id of ids) add(id, 'namedup');
      }
    }
  }
  dupNames.sort((a, b) => b.ids.length - a.ids.length);

  // 5) Ovoz berib tez chiqib ketganlar (ovozi allaqachon ayirilgan; qaytib kelgan bo‘lsa — hozir ham ovozi bor)
  const quick = left.filter((e) => e.type !== 'restore' && e.vt && e.t - e.vt <= AUDIT.quickLeave);
  const quickBy = Array(n).fill(0);
  for (const e of quick) {
    if (e.o >= 0 && e.o < n) quickBy[e.o]++;
    add(e.id, 'quickleave');
  }

  // 6) Har bir ovozga oddiy belgilar
  for (const v of voters) {
    if (Number(v.id) >= p90) add(v.id, 'newest');
    if (oddName(v.n)) add(v.id, 'oddname');
    if (v.f) add(v.id, 'gone');
    if (v.t) {
      const h = hourOf(v.t);
      if (h >= AUDIT.nightFrom && h < AUDIT.nightTo) add(v.id, 'night');
    }
    if (!v.u) add(v.id, 'nouser');
    if (notMember.has(String(v.id))) add(v.id, 'notmember');
  }

  // Ball
  const scored = voters.map((v) => {
    const fl = [...flags.get(String(v.id))];
    const score = fl.reduce((a, f) => a + FLAGS[f].w, 0);
    return { ...v, flags: fl, score };
  });
  const suspects = scored.filter((v) => v.score >= AUDIT.suspectScore).sort((a, b) => b.score - a.score);

  // Variantlar bo‘yicha
  const options = poll.options.map((opt, o) => {
    const mine = scored.filter((v) => v.o === o);
    const sus = mine.filter((v) => v.score >= AUDIT.suspectScore).length;
    const cnt = (f) => mine.filter((v) => v.flags.includes(f)).length;
    return {
      o,
      opt,
      total: mine.length,
      sus,
      share: mine.length ? sus / mine.length : 0,
      cluster: cnt('cluster'),
      burst: cnt('burst'),
      namedup: cnt('namedup'),
      newest: cnt('newest'),
      night: cnt('night'),
      nouser: cnt('nouser'),
      gone: cnt('gone'),
      quick: quickBy[o],
      notmember: cnt('notmember'),
    };
  });

  // Qog‘oz ovozlar auditi
  const paperNotes = [];
  const paperBy = Array(n).fill(0);
  for (const e of [...paperLog].reverse()) {
    for (const [i, from, to] of e.ch || []) {
      paperBy[i] = to;
      const d = to - from;
      const late = poll.deadline && e.t > poll.deadline;
      if (Math.abs(d) >= 50 || late) {
        paperNotes.push({ t: e.t, name: e.name || String(e.by), o: i, from, to, late });
      }
    }
  }
  for (const r of options) {
    r.paper = paperBy[r.o] || 0;
    r.paperHeavy = r.paper > 0 && r.paper > r.total; // qog‘oz ovozi bot orqali ovozdan ko‘p
  }

  return { options, suspects, scored, clusters, bursts, dupNames, quick, paperNotes, total: voters.length };
}

export const riskMark = (share, sus) => (sus === 0 ? '🟢' : share >= 0.25 ? '🔴' : share >= 0.1 ? '🟡' : '🟢');
