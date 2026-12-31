# Telegram so‘rovnoma boti (faqat kanal a’zolari ovoz beradi)

Vercel’da (bepul tarifda ham) ishlaydi — webhook orqali, server doimiy ishlab turishi shart emas.

## Qanday ishlaydi

1. admin botga `/new` yozadi → **rasm** (ostida matn bilan) yuboradi → **variantlarni** (2 tadan 30 tagacha) har birini yangi qatordan yuboradi →
   har bir variant uchun **reja** (maqsad, masalan `130`) kiritadi yoki `/skip` → **ovoz berish muddatini** kiritadi yoki `/skip` →
   **post qaysi kanalga joylanishini** tanlaydi → **ovoz berish uchun majburiy kanallarni** kiritadi (pastda batafsil).
2. Bot ko‘rinishini ko‘rsatadi, «✅ Joylash» bosilsa — post tanlangan kanalga tugmalar bilan joylanadi.
3. Kanaldagi variant tugmasi bosilganda foydalanuvchi **botga o‘tadi**.
4. A’zolik ikki bosqichda tekshiriladi:
   - **Botdan foydalanish uchun** — faol so‘rovnomalarga kiritilgan kanallarga a’zo bo‘lish shart
     (faol so‘rovnoma bo‘lmasa — a’zolik so‘ralmaydi).
     A’zo bo‘lmagan foydalanuvchiga bot hech narsa qilmaydi, faqat «➕ Kanalga o‘tish» va
     «✅ A’zo bo‘ldim — tekshirish» tugmalarini ko‘rsatadi.
   - **Ovoz berish uchun** — **shu so‘rovnomaga biriktirilgan** kanallarning hammasiga a’zo bo‘lish shart.
     A’zo bo‘lmasa, ovoz qabul qilinmaydi va a’zo bo‘lish tugmalari chiqadi.
   - A’zo bo‘lsa, ovoz qabul qilinadi va kanal postidagi sonlar yangilanadi.
5. Har bir foydalanuvchi bitta so‘rovnomada faqat **bir marta** ovoz bera oladi.
6. Adminlar (`ADMIN_IDS`) uchun umumiy a’zolik tekshiruvi yo‘q.
7. Ovoz bergan odam **shu so‘rovnomaning majburiy kanallaridan biridan chiqib ketsa**, uning ovozi avtomatik bekor qilinadi:
   variant soni kamayadi (kanal postida ham), statistikada «🚪 chiqib ketgani uchun ayirildi» deb ko‘rsatiladi,
   foydalanuvchiga esa xabar boradi. Kanalga **qayta a’zo bo‘lsa, ovozi avtomatik ravishda avvalgi variantiga tiklanadi**
   (barcha majburiy kanallarga qaytgandan keyin; yopilgan yoki muddati tugagan so‘rovnomada tiklanmaydi;
   agar u o‘zi qayta ovoz bergan bo‘lsa — tiklanmaydi, ikki marta hisoblanmaydi).
   Chiqib ketgan foydalanuvchiga boradigan xabarda **«📢 Kanalga qaytish»** tugmalari bo‘ladi (u a’zo bo‘lmagan
   barcha kanallar, asosiy kanal birinchi) va «✅ A’zo bo‘ldim — tekshirish» tugmasi — bir bosishda qaytib, ovozini tiklaydi.
   Admin chiqarib yuborgan (ban) foydalanuvchiga tugma o‘rniga adminlarga murojaat qilish so‘raladi.
   Yakunlangan (`/close`) so‘rovnomalar natijasi o‘zgarmaydi.

## iqtidorasti.uz so‘rovnomasi — Telegram akkauntni tasdiqlash

Saytdagi tugma foydalanuvchini botga `/start sv_XXXX` bilan yuboradi. Bunday `/start` da bot oddiy javob o‘rniga
`https://iqtidorasti.uz/telegram/survey-link/` ga POST so‘rov yuboradi (`X-Bot-Secret` sarlavhasi bilan; tana:
`code`, `telegram_id`, `username`, `first_name`; 10 soniya kutadi, redirectga ergashmaydi) va sayt qaytargan `text` ni
foydalanuvchiga oddiy matn qilib yuboradi. `url` `https://` bilan boshlansa — «📝 So‘rovnomaga qaytish» Mini App
tugmasi (Telegram ichida ochiladi), boshqacha bo‘lsa — oddiy havola tugmasi. Xato bo‘lsa (tarmoq, 403, 3xx, 5xx,
JSON emas) foydalanuvchiga «Hozir tasdiqlab bo‘lmadi…» deb yoziladi, sababi Vercel loglariga yoziladi.

Sayt `ok: true` qaytargan foydalanuvchini bot eslab qoladi. Shunday talaba **faol so‘rovnomalarga kiritilgan
kanallardan** biridan chiqsa, bot unga darhol ismi bilan eslatma yuboradi: «iqtidorasti.uz platformasidagi
so‘rovnomada bergan ovozingiz bekor qilinmasligi uchun kanalga qayta a’zo bo‘ling… Kuningiz yaxshi o‘tsin!» —
«📢 Kanalga qaytish», «✅ A’zo bo‘ldim — tekshirish» va «📝 So‘rovnomaga qaytish» tugmalari bilan. Barcha kanallarga
qaytgach — rahmat xabari. Bot so‘rovnomasida ham ovoz bergan bo‘lsa, ikkalasi bitta xabarda.
Platformadagi ovozni bot o‘zgartirmaydi — buni sayt hal qiladi.

Kerakli muhit o‘zgaruvchisi: `SURVEY_BOT_SECRET` — sayt bilan bir xil maxfiy kalit (kodda yo‘q, faqat Vercel’da).
Boshqa `/start` lar (parametrsiz, ovoz berish `v1_2` va h.k.) avvalgidek ishlaydi.

## Albom (2–10 ta rasm)

`/new` dan keyin bir nechta rasmni **birga belgilab** yuborsangiz (albom), bot hammasini yig‘adi va
«✅ Davom etish» tugmasini chiqaradi — barcha rasmlar yuklangach bosing. Ko‘pi bilan 10 ta rasm (Telegram cheklovi).
Rasm ostiga yozilgan matn so‘rovnoma matni bo‘ladi, yozilmagan bo‘lsa — bot alohida so‘raydi (albomda 4000 belgigacha).

Telegram albomga tugma qo‘yishga ruxsat bermaydi, shuning uchun kanalda **avval albom**, darhol **ostida matn va
ovoz berish tugmalari bilan so‘rovnoma posti** chiqadi. Sonlar, TOP-3 ranglari va boshqa hammasi shu postda yangilanadi.
Bitta rasm yuborilsa — avvalgidek, rasm va tugmalar bitta postda. Matn 1024 belgidan uzun bo‘lsa (Telegram rasm osti
cheklovi), bitta rasmda ham xuddi albomdagidek: avval rasm, darhol ostida matn va tugmalar (4000 belgigacha).

## Kanallar — bot orqali (/new va /kanallar)

So‘rovnoma yaratishda (`/new`) muddatdan keyin bot ikki narsani so‘raydi:

1. **📢 Post qaysi kanalga joylansin** — taklif qilingan tugmadan tanlang yoki yuboring: `@kanal`,
   `https://t.me/kanal`, yopiq kanal bo‘lsa — o‘sha kanaldan biror postni botga **forward** qiling.
2. **🔐 Ovoz berish uchun majburiy kanallar** — post kanali odatda majburiy (birinchi turadi); «🔓 Post kanalini
   majburiy qilmaslik» bosilsa — post o‘sha kanalda chiqadi, lekin unga a’zolik talab qilinmaydi. Ro‘yxat bo‘sh
   qolsa — a’zolik umuman talab qilinmaydi. Qo‘shimcha kanallarni
   xuddi shunday yuboring (bir nechtasini har birini yangi qatordan, yoki bittadan forward), «📋 Avvalgidek» —
   oldingi so‘rovnoma kanallari, «🗑» — qo‘shimchalarni olib tashlash, «✅ Tayyor» — davom etish.

Bot har bir kanalni **darhol tekshiradi**: kanal mavjudmi va bot unda **admin**mi (post kanalida — post joylash huquqi
bilan). Admin bo‘lmasa, kanal qabul qilinmaydi va sababi yoziladi — keyin ovoz berishda xato bo‘lmaydi.

Har bir so‘rovnoma **o‘z kanallari** bo‘yicha ishlaydi: ovoz berishda a’zolik, kanaldan chiqib ketganda ovozni
ayirish, qaytganda tiklash, «Kanalga qaytish» tugmalari, `/eslatma` va `/chiqqanlar` — hammasi shu ro‘yxat bo‘yicha.

Majburiy kanallar **faqat so‘rovnoma yaratishda** kiritiladi — «standart» kanallar yo‘q. Botdan foydalanish (`/start`)
uchun hozir faol so‘rovnomalarning kanallariga a’zolik tekshiriladi; faol so‘rovnoma bo‘lmasa, a’zolik so‘ralmaydi.
«📋 Avvalgidek» — oxirgi so‘rovnomada kiritilgan kanallar.

**`/kanallar`** — faol so‘rovnomalar kanallari va «✏️ #ID majburiy kanallarini o‘zgartirish». Yangi ovozlar va chiqib
ketish nazorati yangi ro‘yxat bo‘yicha ishlaydi, allaqachon berilgan ovozlarga ta’sir qilmaydi. Post kanali o‘zgarmaydi.

Vercel’dagi `POST_CHANNEL` / `REQUIRED_CHANNELS` faqat shu funksiyadan oldin yaratilgan (kanallari kiritilmagan)
so‘rovnomalar uchun ishlatiladi — ularni ham `/kanallar` orqali o‘zgartirish mumkin.

## /audit — nakrutka (soxta ovoz) auditi

`/audit` (yoki `/audit ID`) bazadagi barcha ovozlarni tahlil qiladi va har bir variant bo‘yicha shubhali ovozlar
sonini ko‘rsatadi (🟢 toza · 🟡 e’tibor bering · 🔴 shubhali ovozlar 25%+). Tekshiriladigan belgilar:

| Belgi | Ball | Ma’nosi |
|---|---|---|
| 🧬 ID lar ketma-ket | 3 | akkauntlar deyarli bir vaqtda ochilgan va bitta variantga ovoz bergan (3+ ta) |
| 🌊 To‘lqin | 2 | 10 daqiqada bitta variantga 10+ ovoz va shu paytdagi ovozlarning 80%+ i |
| 👥 Bir xil ism | 2 | bitta variantda bir xil ism 3+ marta |
| 🏃 Tez chiqib ketgan | 2 | ovoz berib 1 soat ichida kanaldan chiqqan |
| Eng yangi akkaunt | 1 | ID bo‘yicha eng yuqori 10% |
| G‘ayrioddiy ism / akkaunt topilmadi | 1 | harfsiz, raqamli, juda qisqa ism; o‘chirilgan akkaunt |
| Tun / username yo‘q | 0.5 | 01:00–06:00 da ovoz bergan; username yo‘q |

**📈 Sakrashlar va dinamika.** Audit har bir variantning soatlik ovozlarini ko‘rib, **sakrashlarni** topadi: bir soatda
15+ ovoz, odatdagidan 4 barobar ko‘p va shu soatdagi ovozlarning 60%+ i. «🔬 Sakrash tahlili» sakrash paytidagi ovozlarni
qolgan ovozlar bilan solishtiradi: yangi akkauntlar ulushi, username va profil rasmi yo‘qlar, ID lari ketma-ketlar,
bir xil ismlar, tun, eng zich daqiqadagi ovozlar (30+ — odamlarga xos emas), tasodifiy (avtomatik yaratilgan)
username’lar, Vyetnamcha ism/username’lar (sotib olingan akkauntlar belgisi), ovozlar oralig‘i bir xilligi (CV — robotlarda 0.5 dan past), Premium va Telegram tili (shu
yangilanishdan keyingi ovozlar uchun) — va xulosa beradi: 🔴 kuchli belgilar (3+ dalil) · 🟠 jiddiy shubha · 🟡 kuchsiz ·
🟢 farq yo‘q (tabiiy). Sakrash ovozlari ro‘yxati CSV da. «📈 Ovozlar dinamikasi» — kunlar bo‘yicha va har bir variant
soatma-soat grafigi (🔺 — sakrash). «♻️ Ommaviy qayta tiklanishlar» — kanalga qaytganlar ovozi tiklangan paytlar
(post’dagi son oshadi, lekin bu yangi ovoz emas). «🖼 Profil rasmlarini tekshirish» — har bir ovoz beruvchida profil
rasmi bor-yo‘qligi (belgi, 1 ball).

**📢 Kanal a’zoligi** (auditdagi «📢 Kanal a’zoligini tekshirish»): har bir variantga ovoz berganlar (faqat hisobdagi,
faol ovozlar) tanlangan kanalga — masalan `@maroq_game` — hozir a’zomi yoki yo‘qligi tekshiriladi va variantlar
bo‘yicha ✅ a’zo / ❌ a’zo emas ulushi ko‘rsatiladi, a’zo bo‘lmaganlar ro‘yxati bilan. Bot o‘sha kanalda admin bo‘lishi
shart. Ko‘p ovozda tekshiruv qismlarga bo‘linadi («▶️ Davom ettirish»); natija 6 soat saqlanadi («🔄 Qayta tekshirish»
— yangidan). Tekshirilgandan keyin a’zo bo‘lmaganlar auditga belgi (1.5 ball) sifatida qo‘shiladi, variantda a’zo
bo‘lmaganlar 30%+ bo‘lsa — variant 🔴.

Ball **3.5** va undan yuqori bo‘lsa — shubhali. Qog‘oz ovozlar ham tekshiriladi: 50+ lik bir martalik o‘zgarish, muddat
tugagandan keyingi kiritish, bot orqali ovozdan ko‘p qog‘oz ovoz. «🚩 Shubhali ovozlar» — ro‘yxat (ID, ism, belgilar),
«📄 To‘liq hisobot (CSV)» — har bir ovoz bali bilan. Belgilar **shubha, isbot emas**: guruh bo‘lib birga ovoz berish
ham to‘lqin beradi, shuning uchun bitta belgining o‘zi bilan ovoz shubhali deb hisoblanmaydi. Audit ovozlarni o‘chirmaydi.

## /qogoz — qog‘oz ovozlar

Mas’ullar qog‘oz variantda yig‘gan ovozlarni admin variantlarga qo‘shadi: `/qogoz` (yoki `/results` dagi
«📝 Qog‘oz ovozlarni kiritish»), keyin variant raqami va son:

- `3+25` — 3-variantga 25 ta qo‘shish; `3-5` — xato bo‘lsa ayirish; `3=40` — aniq son qilib belgilash;
- bir nechtasi — har biri yangi qatordan yoki vergul bilan (`2+30, 5+12`);
- variantlar soniga teng sonlar ro‘yxati — har biriga tartib bilan qo‘shiladi.

Bot oldin natijani ko‘rsatadi, «✅ Tasdiqlash» dan keyin saqlaydi va kanal postidagi sonlar, TOP-3 va reja ranglari
**jami** (bot orqali + qog‘oz) bo‘yicha yangilanadi. Qog‘oz ovozlar alohida saqlanadi: `/results` da har bir variant
uchun «📱 bot orqali · 📝 qog‘oz» ko‘rinadi, kanaldan chiqib ketish faqat bot orqali berilgan ovozlarga ta’sir qiladi.
«🧾 Kiritish tarixi» — kim, qachon, qaysi variantga qancha kiritgani. Tezkor: `/qogoz 1 3+25`.

## /reja — faol so‘rovnomaga reja kiritish

`/reja` yozilsa, bot faol so‘rovnomani tanlashni so‘raydi (bitta bo‘lsa — darhol ochadi), har bir variantning
hozirgi rejasi va ovozini ko‘rsatadi. Keyin yuborasiz:

| Yuborasiz | Natija |
|---|---|
| `130` | hamma variantlarga 130 |
| har qatorda bitta son | har bir variantga tartib bilan |
| `2=150` yoki `2=150, 5=200` | faqat shu variant(lar)ga |
| `0` | rejani olib tashlash |

Bir qatorda ham bo‘ladi: `/reja 1 130`, `/reja 1 2=150`. Statistika xabaridagi «🎯 Rejani o‘zgartirish» tugmasi ham shu oynani ochadi.

## /tahrir — variantlarni tahrirlash

`/tahrir` yozilsa, bot so‘rovnoma variantlarini raqamlari bilan ko‘rsatadi. Keyin yuborasiz (bir nechtasini har birini yangi qatordan):

| Yuborasiz | Natija |
|---|---|
| `3=Yangi nom` | 3-variant nomi o‘zgaradi (ovozlari saqlanadi) |
| `+Yangi variant` | yangi variant qo‘shiladi (ko‘pi bilan 30 ta) |

Bir qatorda ham bo‘ladi: `/tahrir 1 3=Yangi nom`. Saqlangach, kanal postidagi tugmalar avtomatik yangilanadi.
Reja kiritilgan bo‘lsa va hammaning rejasi bir xil bo‘lsa, yangi variantga ham shu reja qo‘yiladi, aks holda `/reja` bilan kiritasiz.

## /royxat — kim kimga ovoz bergan (faqat adminlar)

- Ovoz berganlar ro‘yxati: ism (bosilsa profili ochiladi), @username, qaysi variantga va qachon ovoz bergani.
  Eng yangisi yuqorida, 20 tadan sahifalarga bo‘lingan (◀️ ▶️), variant bo‘yicha filtr tugmalari bor.
- «🚪 Chiqib ketganlar» — kim, qaysi variantdan, **qaysi kanaldan** chiqib ketgani (yoki chiqarib yuborilgani) va qachon.
- «♻️ Qaytganlar» — kanalga qayta a’zo bo‘lib, ovozi avtomatik tiklanganlar.
- «📊 Chiqib ketish statistikasi» (yoki `/chiqqanlar`, `/chiqqanlar ID`) — nechta odam chiqib ketgani (o‘zi chiqdi /
  chiqarib yuborildi), **qaysi kanaldan nechta**, nechtasi qaytgani, hozir nechta ovoz ayirilgani va qaysi variantdan.
  ID ko‘rsatilmasa — barcha so‘rovnomalar bo‘yicha umumiy. Faqat ovoz bergandan keyin chiqib ketganlar hisoblanadi.
- «📨 Chiqib ketganlarga eslatma» (yoki `/eslatma`, `/eslatma ID`) — ovozi ayirilgan va hali qaytmagan har bir
  foydalanuvchiga shaxsiy xabar: qaysi kanal(lar)dan chiqqani, qaysi variantga bergan ovozi ayirilgani, so‘rovnoma
  tugashiga qancha qolgani va «📢 Kanalga qaytish» tugmalari. Avval namuna va odamlar soni ko‘rsatiladi, «Yuborish»
  bosilgandan keyin yuboriladi. Bir odamga 12 soatda ko‘pi bilan bitta eslatma; chiqarib yuborilganlarga yuborilmaydi;
  kanalga allaqachon qaytganlarning ovozi darhol tiklanadi. Ko‘p odam bo‘lsa — «▶️ Davom ettirish» tugmasi chiqadi.
- `/bloklaganlar` (`/bloklaganlar ID`) — botga xabar yetib bormaydiganlar: botni bloklagan, akkaunti o‘chirilgan,
  chat topilmadi — ismi, username, qaysi variantga ovoz bergani (faol yoki ayirilgan) bilan. «🔎 Haqiqiy holatni
  tekshirish» har bir ovoz berganga ko‘rinmas «yozmoqda…» signalini yuborib, kim haqiqatan bloklaganini aniqlaydi
  (xabar qoldirmaydi). Botga qayta yozgan yoki /start bosgan foydalanuvchi ro‘yxatdan avtomatik chiqadi.
- `/yuborilmadi` (`/yuborilmadi ID`) yoki eslatma hisobotidagi «📋 Kimlarga yuborilmadi» / «✅ Kimlarga yuborildi» —
  eslatma har bir odamga yetib borgan-bormagani: ID, ism, username, varianti, sababi va vaqti; Excel (CSV) fayl ham bor.
  Bu funksiyadan oldingi yuborishlarda natija saqlanmagan — ular «❓» bilan chiqadi, «🔎 Tekshirish» ularni aniqlaydi.
- «📄 Excel (CSV)» — to‘liq ro‘yxat fayl ko‘rinishida (Excel’da ochiladi).
- `/royxat 1` — 1-so‘rovnoma, `/royxat 1 2` — faqat 2-variantga ovoz berganlar.
- Oddiy foydalanuvchilar bu buyruqni ishlata olmaydi.
- Har bir qator: `ID 1315159345 (Ism Familiya, @username) → Variant · vaqt`. Ismi saqlanmagan eski ovozlar uchun bot ism va username ni Telegram’dan o‘zi olib, saqlab qo‘yadi (botni bloklaganlar faqat ID bilan qoladi).

Ovoz **shu so‘rovnomaning majburiy kanallaridan** biridan chiqib ketilganda ayiriladi
(ovoz berish uchun ularning hammasiga a’zolik shart).

## Tugma ranglari

**Reja kiritilgan bo‘lsa** — har bir variant rangi reja bajarilishiga qarab:

| Rang | Shart |
|---|---|
| 🟢 yashil | reja bajarildi (≥100%) |
| 🔵 ko‘k | 50–99% |
| 🔴 qizil | 50% dan kam |

Chegaralarni `PLAN_GREEN` (standart `100`) va `PLAN_BLUE` (standart `50`) o‘zgaruvchilari bilan o‘zgartirish mumkin.
Rejasi `0` bo‘lgan variant rangsiz qoladi. Medallar (🥇🥈🥉) baribir eng ko‘p ovoz olganlarda turadi.

**Reja kiritilmagan bo‘lsa** — TOP-3 bo‘yicha (pastga qarang).

## TOP-3 (medal va rang)

Eng ko‘p ovoz olgan 3 ta variant kanal postida medal va rangli tugma bilan ajratiladi:

```
🥇 Musayeva Odinaxon — 52      (yashil)
🥈 Turgunov Qudratillo — 47    (ko‘k)
🥉 Qodirov Maqsudbek — 40      (ko‘k)
   Mamasolieva Matlyubaxon — 12
```

- 🥇🥈🥉 o‘rinlardagilar postda **eng tepada** turadi (o‘rni bo‘yicha), qolganlar asl tartibda.
- Har bir ovozdan (va kanaldan chiqib ketishdan) keyin reyting qayta hisoblanadi, medallar o‘z-o‘zidan ko‘chadi. Tartib o‘zgarsa ham har bir tugma o‘z variantiga ovoz beradi.
- Ovoz bosilgan zahoti bazaga yoziladi. Ovozlar juda tez kelganda Telegram post tahririni vaqtincha cheklashi mumkin —
  bunday holda post keyingi ovozda yoki 1 daqiqa ichida avtomatik yangilanadi (raqamlar yo‘qolmaydi).
- Teng ovozlilar bir xil medal oladi (olimpiada tartibi): 5, 5, 4 → 🥇 🥇 🥉.
- Ovozi yo‘q (0) variantlarga medal berilmaydi.
- Rangli tugmalar Telegram’ning 2026-yil fevraldan keyingi ilovalarida ko‘rinadi; eski ilovalarda faqat medal ko‘rinadi.
- `HIGHLIGHT_TOP` — nechta o‘rin ajratilsin (`1`–`3`, standart `3`; `0` — o‘chirish).
- `SHOW_COUNTS=false` bo‘lsa, reyting ham yashiriladi (yakunlangach ko‘rinadi).

## Ovoz berish muddati

Muddat formatlari (Toshkent vaqti, boshqa vaqt mintaqasi uchun `TZ_NAME`, masalan `Europe/Moscow`):
- `25.12.2026 18:00`, `25.12 18:00`, `25.12.2026` (kun oxiri — 23:59), `18:00` (bugun yoki ertaga);
- `30 daqiqa`, `12 soat`, `3 kun`, `1 hafta`;
- `/skip` — muddatsiz.

Muddat qo‘yilgan bo‘lsa, kanal postida «⏳ 25.12.2026 18:00 gacha» tugmasi chiqadi (bosilsa, qancha vaqt qolgani ko‘rinadi).
Muddat tugagach ovoz berish avtomatik yopiladi, post tugmasi «⏰ Ovoz berish muddati tugagan» ga o‘zgaradi
va so‘rovnomani yaratgan adminga yakuniy natijalar yuboriladi.

Muddat o‘tgandan keyin hech kim ovoz bera olmaydi (bu aniq ishlaydi). Kanal postidagi yozuv esa botga
navbatdagi so‘rov kelganda (istalgan foydalanuvchidan) yangilanadi. Post aynan o‘z vaqtida yangilanishini xohlasangiz,
[cron-job.org](https://cron-job.org) da bepul vazifa yarating — har 5 daqiqada quyidagi manzilni ochsin:

```
https://<loyihangiz>.vercel.app/api/cron?secret=<WEBHOOK_SECRET>
```

`/deadline ID ...` bilan muddatni uzaytirish mumkin — muddat tugagani uchun yopilgan so‘rovnoma qayta ochiladi.

## Reja va statistika (admin uchun)

Reja kiritish formati:
- `130` — hamma variantlar uchun bir xil;
- har bir variant uchun alohida son, har birini yangi qatordan (variantlar tartibida);
- `/skip` — rejasiz.

| Buyruq | Vazifasi |
|---|---|
| `/new` | Yangi so‘rovnoma |
| `/stats` | Umumiy statistika: barcha so‘rovnomalar, jami ovozlar, jami reja va bajarilish %, chiqib ketganlar soni |
| `/results ID` | Bitta so‘rovnoma: har bir variant `ovoz / reja (%)`, qancha qolgani, chiqib ketganlar |
| `/reja` | Faol so‘rovnoma variantlariga reja kiritish/o‘zgartirish (pastda batafsil) |
| `/tahrir` | Variantlar nomini o‘zgartirish, yangi variant qo‘shish |
| `/royxat` | Kim kimga ovoz bergan va kanaldan chiqib ketganlar ro‘yxati, Excel (CSV) fayl |
| `/target ID 130`, `/target ID 2 150` | Rejani tezkor o‘zgartirish (eski usul) |
| `/deadline ID 25.12.2026 18:00` | Muddatni o‘zgartirish (`3 kun`, `12 soat` ham bo‘ladi; `off` — olib tashlash) |
| `/close ID`, `/open ID` | Ovoz berishni yakunlash / qayta ochish |
| `/cancel` | Joriy amalni bekor qilish |

Statistika xabaridagi «🔄 Yangilash» tugmasi raqamlarni joyida yangilaydi.
Kanal postida faqat ovozlar soni ko‘rinadi, reja va foizlarni faqat admin ko‘radi.

## O‘rnatish (taxminan 10 daqiqa)

### 1. Bot yaratish
- [@BotFather](https://t.me/BotFather) → `/newbot` → **token**ni oling.
- O‘zingizning Telegram ID’ingizni [@userinfobot](https://t.me/userinfobot) dan bilib oling.

### 2. Botni kanalga admin qilish
So‘rovnoma joylanadigan kanalga **va** a’zolik tekshiriladigan har bir kanalga botni **administrator** qilib qo‘shing
(post joylash huquqi bilan). Admin bo‘lmasa, bot a’zolikni tekshira olmaydi.

### 3. Vercel’ga joylash
1. Ushbu repozitoriyni [vercel.com/new](https://vercel.com/new) orqali import qiling (Framework: **Other**).
2. Loyiha → **Storage** (yoki Marketplace) → **Upstash for Redis** → *Create* va loyihaga ulang.
   Kerakli o‘zgaruvchilar (`KV_REST_API_URL`/`KV_REST_API_TOKEN` yoki `REDIS_URL`) avtomatik qo‘shiladi — bot ularning har birini taniydi. «Redis — Official Redis for Vercel» (Redis Cloud) ham ishlaydi.
3. **Settings → Environment Variables** ga qo‘shing:

| O‘zgaruvchi | Misol | Izoh |
|---|---|---|
| `BOT_TOKEN` | `123456:AAA...` | BotFather tokeni |
| `ADMIN_IDS` | `111111111,222222222` | So‘rovnoma yarata oladiganlar |
| `RECOMMEND_CHANNEL` | `@abdujalil_chirmashev` | Ixtiyoriy. Ovoz qabul qilingandan keyin alohida xabarda «💡 Tavsiya» qilinadigan kanal (standart — @abdujalil_chirmashev). `off` — o‘chiriladi |
| `SURVEY_BOT_SECRET` | `uzun_tasodifiy_kalit` | iqtidorasti.uz bilan bog‘lash uchun maxfiy kalit (sayt bilan bir xil). Bo‘lmasa, `sv_` havolalarida «Hozir tasdiqlab bo‘lmadi» chiqadi |
| `POST_CHANNEL` | `@mening_kanalim` | Ixtiyoriy (endi kanal bot orqali tanlanadi — boshlang‘ich qiymat). **Asosiy kanal**: post shu yerga joylanadi, ovoz berish uchun shu kanalga a’zolik shart (`@username` yoki `-100...`) |
| `REQUIRED_CHANNELS` | `@kanal1,@kanal2` | Ixtiyoriy. Qo‘shimcha majburiy kanallar. Botdan foydalanish va ovoz berish uchun asosiy kanal **va** shu kanallarga a’zolik shart; ro‘yxatlarda asosiy kanal birinchi turadi |
| `WEBHOOK_SECRET` | `MaxfiySoz_123` | Faqat `A-Z a-z 0-9 _ -` |
| `SHOW_COUNTS` | `true` | Tugmalarda ovozlar soni ko‘rinsinmi |
| `PLAN_GREEN`, `PLAN_BLUE` | `100`, `50` | Ixtiyoriy. Reja bo‘yicha rang chegaralari (%) |
| `HIGHLIGHT_TOP` | `3` | Ixtiyoriy. TOP nechta variant medal/rang bilan ajratilsin (`0` — o‘chirish) |

4. O‘zgaruvchilarni qo‘shgach **Redeploy** qiling.

### 4. Webhook’ni yoqish
Brauzerda bir marta oching:

```
https://<loyihangiz>.vercel.app/api/setup?secret=<WEBHOOK_SECRET>
```

Javobda hamma qatorlar ✅ bo‘lishi kerak (token, Redis, webhook, bot kanallarda admin).
Biror ❌ bo‘lsa — yonidagi izohga qarab tuzating va sahifani qayta oching.

Tayyor! Botga `/new` yozing.

> Kanaldan chiqib ketganlarni bilish uchun Telegram botga `chat_member` yangiliklarini yuborishi kerak.
> Bu `/api/setup` orqali yoqiladi — kodni yangilagandan keyin ham `/api/setup` ni **qayta oching**.

## Lokal sinov (ixtiyoriy)

```bash
cp .env.example .env   # qiymatlarni to‘ldiring
npm install
npm run dev            # long polling rejimi
```

Redis ko‘rsatilmasa, lokal rejimda ma’lumotlar xotirada saqlanadi (qayta ishga tushganda o‘chadi).
Lokal sinovdan keyin Vercel’ga qaytish uchun `/api/setup` ni qayta oching.

## Eslatmalar
- Yopiq (private) kanal uchun bot taklif havolasini o‘zi oladi — buning uchun botda «foydalanuvchilarni taklif qilish» huquqi bo‘lsin.
- Juda ko‘p ovoz bir vaqtda kelsa, Telegram post tugmalarini yangilashni vaqtincha cheklashi mumkin — sonlar keyingi ovozda to‘g‘rilanadi, ovozlarning o‘zi esa Redis’da aniq saqlanadi (`/results`).
- Chiqib ketishni kuzatish bot asosiy kanalda **admin** bo‘lgandagina ishlaydi. Bot ulanmasdan oldin chiqib ketganlar hisobga olinmaydi.
- Kanaldan chiqib ketishni kuzatish oxirgi 50 ta so‘rovnoma uchun ishlaydi.

## Tuzilma
```
api/webhook.js   – Telegram yangiliklarini qabul qiladi
api/setup.js     – webhook o‘rnatish va sozlamalarni tekshirish
api/cron.js      – muddati tugagan so‘rovnomalarni yopish (ixtiyoriy tashqi cron uchun)
lib/bot.js       – bot mantig‘i (so‘rovnoma yaratish, a’zolik tekshiruvi, ovoz berish)
lib/db.js        – Upstash Redis (lokal sinovda — xotira)
lib/telegram.js  – Bot API so‘rovlari
lib/time.js      – muddatni o‘qish va ko‘rsatish
scripts/dev.js   – lokal polling rejimi
```
