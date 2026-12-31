// Bot menyusidagi buyruqlar (setMyCommands)
export const USER_COMMANDS = [{ command: 'start', description: 'Boshlash' }];

export const ADMIN_COMMANDS = [
  { command: 'new', description: 'Yangi so‘rovnoma' },
  { command: 'kanallar', description: 'Faol so‘rovnomalarning majburiy kanallari' },
  { command: 'reja', description: 'Faol so‘rovnoma variantlariga reja kiritish' },
  { command: 'audit', description: 'Nakrutka auditi: shubhali ovozlar' },
  { command: 'qogoz', description: 'Qog‘oz ovozlarni variantlarga qo‘shish' },
  { command: 'tahrir', description: 'Variantlarni tahrirlash va qo‘shish' },
  { command: 'stats', description: 'Umumiy statistika' },
  { command: 'royxat', description: 'Kim kimga ovoz bergan va chiqib ketganlar ro‘yxati' },
  { command: 'chiqqanlar', description: 'Chiqib ketish statistikasi: qaysi kanaldan nechta' },
  { command: 'eslatma', description: 'Chiqib ketganlarga qaytish haqida eslatma yuborish' },
  { command: 'bloklaganlar', description: 'Botni bloklaganlar ro‘yxati va tekshirish' },
  { command: 'yuborilmadi', description: 'Eslatma kimlarga yuborilmadi / yuborildi' },
  { command: 'results', description: 'So‘rovnoma statistikasi: /results ID' },
  { command: 'deadline', description: 'Muddat: /deadline ID 25.12.2026 18:00' },
  { command: 'close', description: 'Yakunlash: /close ID' },
  { command: 'open', description: 'Qayta ochish: /open ID' },
  { command: 'cancel', description: 'Bekor qilish' },
];
