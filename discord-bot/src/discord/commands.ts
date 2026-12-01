import { SlashCommandBuilder, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';

/**
 * Registered per approved server (guild commands show up instantly; global ones can take an hour and would also
 * appear in servers that are still waiting for approval).
 */
export const COMMANDS: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [
  new SlashCommandBuilder()
    .setName('mulai')
    .setDescription('Putar lagu di voice channel kamu, atau masukkan ke antrean')
    .addStringOption((o) => o.setName('lagu').setDescription('Judul atau link lagu/playlist').setRequired(true).setMaxLength(300))
    .setDMPermission(false)
    .toJSON(),
  new SlashCommandBuilder()
    .setName('ganti')
    .setDescription('Lewati ke lagu berikutnya, atau langsung putar lagu lain')
    .addStringOption((o) => o.setName('lagu').setDescription('Judul atau link (kosongkan untuk lewati)').setRequired(false).setMaxLength(300))
    .setDMPermission(false)
    .toJSON(),
  new SlashCommandBuilder().setName('diem').setDescription('Berhenti, kosongkan antrean, keluar dari voice').setDMPermission(false).toJSON(),
  new SlashCommandBuilder().setName('bebas').setDescription('Nyalakan atau matikan autoplay lagu senada').setDMPermission(false).toJSON(),
  new SlashCommandBuilder().setName('antrean').setDescription('Lihat daftar lagu berikutnya').setDMPermission(false).toJSON(),
  new SlashCommandBuilder().setName('lagu').setDescription('Lagu yang sedang diputar').setDMPermission(false).toJSON(),
  new SlashCommandBuilder().setName('lirik').setDescription('Lirik berjalan lagu yang sedang diputar, hanya untukmu').setDMPermission(false).toJSON(),
  new SlashCommandBuilder().setName('status').setDescription('Keadaan bot (khusus pemilik)').setDMPermission(false).toJSON(),
];
