# Telegram so‘rovnoma boti (faqat kanal a’zolari ovoz beradi)

Vercel’da (bepul tarifda ham) ishlaydi — webhook orqali, server doimiy ishlab turishi shart emas.

## Qanday ishlaydi

1. Admin botga `/new` yozadi → **rasm** (ostida matn bilan) yuboradi → **variantlarni** har birini yangi qatordan yuboradi.
2. Bot ko‘rinishini ko‘rsatadi, «✅ Joylash» bosilsa — post kanalga tugmalar bilan joylanadi.
3. Kanaldagi variant tugmasi bosilganda foydalanuvchi **botga o‘tadi**.
4. A’zolik ikki bosqichda tekshiriladi:
   - **Botdan foydalanish uchun** — `REQUIRED_CHANNELS` dagi kanal(lar)ga a’zo bo‘lish shart.
     A’zo bo‘lmagan foydalanuvchiga bot hech narsa qilmaydi, faqat «➕ Kanalga o‘tish» va
     «✅ A’zo bo‘ldim — tekshirish» tugmalarini ko‘rsatadi.
   - **Ovoz berish uchun** — yuqoridagilarga qo‘shimcha ravishda **asosiy kanalga** (`POST_CHANNEL`) a’zo bo‘lish shart.
     A’zo bo‘lmasa, ovoz qabul qilinmaydi va a’zo bo‘lish tugmalari chiqadi.
   - A’zo bo‘lsa, ovoz qabul qilinadi va kanal postidagi sonlar yangilanadi.
5. Har bir foydalanuvchi bitta so‘rovnomada faqat **bir marta** ovoz bera oladi.
6. Adminlar (`ADMIN_IDS`) uchun umumiy a’zolik tekshiruvi yo‘q.

Admin buyruqlari: `/new`, `/polls`, `/results ID`, `/close ID`, `/open ID`, `/cancel`.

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
   Kerakli `KV_REST_API_URL` va `KV_REST_API_TOKEN` avtomatik qo‘shiladi.
3. **Settings → Environment Variables** ga qo‘shing:

| O‘zgaruvchi | Misol | Izoh |
|---|---|---|
| `BOT_TOKEN` | `123456:AAA...` | BotFather tokeni |
| `ADMIN_IDS` | `111111111,222222222` | So‘rovnoma yarata oladiganlar |
| `POST_CHANNEL` | `@mening_kanalim` | **Asosiy kanal**: post shu yerga joylanadi, ovoz berish uchun shu kanalga a’zolik shart (`@username` yoki `-100...`) |
| `REQUIRED_CHANNELS` | `@kanal1,@kanal2` | Ixtiyoriy. **Botdan umuman foydalanish** uchun a’zo bo‘lish shart bo‘lgan kanallar. Bo‘sh bo‘lsa — `POST_CHANNEL` |
| `WEBHOOK_SECRET` | `MaxfiySoz_123` | Faqat `A-Z a-z 0-9 _ -` |
| `SHOW_COUNTS` | `true` | Tugmalarda ovozlar soni ko‘rinsinmi |

4. O‘zgaruvchilarni qo‘shgach **Redeploy** qiling.

### 4. Webhook’ni yoqish
Brauzerda bir marta oching:

```
https://<loyihangiz>.vercel.app/api/setup?secret=<WEBHOOK_SECRET>
```

Javobda hamma qatorlar ✅ bo‘lishi kerak (token, Redis, webhook, bot kanallarda admin).
Biror ❌ bo‘lsa — yonidagi izohga qarab tuzating va sahifani qayta oching.

Tayyor! Botga `/new` yozing.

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
- Foydalanuvchi ovoz bergandan keyin kanaldan chiqsa ham, ovozi saqlanib qoladi.

## Tuzilma
```
api/webhook.js   – Telegram yangiliklarini qabul qiladi
api/setup.js     – webhook o‘rnatish va sozlamalarni tekshirish
lib/bot.js       – bot mantig‘i (so‘rovnoma yaratish, a’zolik tekshiruvi, ovoz berish)
lib/db.js        – Upstash Redis (lokal sinovda — xotira)
lib/telegram.js  – Bot API so‘rovlari
scripts/dev.js   – lokal polling rejimi
```
