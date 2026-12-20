import type { Dictionary } from '../i18n';

/** English for the auth area. Key = the Indonesian text exactly as written in the code. */
export const auth: Dictionary = {
  // LandingPage
  'Musikmu, [ke mana pun] kamu pergi.': 'Your music, [wherever] you go.',
  Masuk: 'Sign in',
  'Sudah dibuatkan akun? Masuk di sini.': 'Got an account? Sign in here.',
  'Nama pengguna': 'Username',
  'Kata sandi': 'Password',
  Sembunyikan: 'Hide',
  Tampilkan: 'Show',
  'Tidak ada koneksi ke server. Periksa internetmu.': 'No connection to the server. Check your internet.',
  'Belum kebagian akun? Tinggal minta ke admin.': "Don't have an account yet? Just ask the admin.",
  'Bebas iklan, dengerin bareng orang-orang terdekat, dan lanjut persis dari titik terakhir, di HP, laptop, atau di mana saja.':
    'Ad-free, listen together with the people closest to you, and pick up right where you left off, on your phone, laptop or anywhere.',

  // ChangePasswordScreen
  'Kata sandi baru dan konfirmasinya belum sama.': "The new password and its confirmation don't match.",
  'Kata sandi baru harus berbeda dari yang sementara.': 'The new password must be different from the temporary one.',
  'Buat kata sandi baru': 'Create a new password',
  'Kata sandi tadi hanya sementara. Ganti dengan yang hanya kamu yang tahu.': 'That password was only temporary. Replace it with one only you know.',
  'Kata sandi sementara': 'Temporary password',
  'Kata sandi baru': 'New password',
  'Ulangi kata sandi baru': 'Repeat new password',
  'Simpan dan lanjut': 'Save and continue',
  'Kata sandi baru minimal {n} karakter.': 'The new password needs at least {n} characters.',
  'Keluar dari akun': 'Sign out',

  // authApi fallbacks
  'Tidak bisa terhubung ke server. Periksa koneksimu.': "Can't reach the server. Check your connection.",
  'Gagal masuk. Coba lagi.': "Couldn't sign in. Try again.",
  'Gagal mengganti kata sandi.': "Couldn't change the password.",

  // deviceInfo (the name other devices of the account see)
  'Tablet Android': 'Android tablet',
};
