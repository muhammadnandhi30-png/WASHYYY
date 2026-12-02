/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import { Order, OrderItem, KategoriLayanan, Settings, NotificationLog } from './types.js';

dotenv.config();

// Konfigurasi Supabase (normalisasi URL jika user menyertakan /rest/v1 atau trailing slash)
const rawSupabaseUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').trim();
const supabaseUrl = rawSupabaseUrl.replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');
const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const anonKey = (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

let supabasePrimary: SupabaseClient | null = null;
let supabaseAnonFallback: SupabaseClient | null = null;
export let supabase: SupabaseClient | null = null;
export let isUsingSupabase = false;

if (supabaseUrl && (serviceRoleKey || anonKey)) {
  try {
    if (serviceRoleKey) {
      supabasePrimary = createClient(supabaseUrl, serviceRoleKey, {
        auth: { persistSession: false },
      });
    }
    if (anonKey && anonKey !== serviceRoleKey) {
      supabaseAnonFallback = createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false },
      });
    }
    supabase = supabasePrimary || supabaseAnonFallback;
    isUsingSupabase = Boolean(supabase);
    console.log('[Database] Terhubung ke Supabase PostgreSQL:', supabaseUrl);
  } catch (err) {
    console.warn('[Database] Gagal menginisialisasi Supabase client. Menggunakan in-memory storage fallback.', err);
    isUsingSupabase = false;
  }
} else {
  console.log('[Database] Kredensial Supabase tidak ditemukan di .env. Menggunakan in-memory repository.');
}

// ----------------------------------------------------------------------------
// IN-MEMORY REPOSITORY (FALLBACK & DATA BUFFER)
// Memastikan aplikasi dapat langsung dijalankan dan diuji tanpa konfigurasi database eksternal
// ----------------------------------------------------------------------------
function generateInvoiceCode(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const rand = String(Math.floor(10 + Math.random() * 90));
  return `LDR-${year}${month}${day}-${hh}${mm}${ss}${rand}`;
}

let settingsCacheExpiresAt = 0;

function isNetworkFailure(err: any): boolean {
  const msg = String(err?.message || err?.details || err || '').toLowerCase();
  return msg.includes('fetch failed') || msg.includes('enotfound') || msg.includes('econnrefused') || msg.includes('etimedout');
}

function isInvalidApiKeyError(err: any): boolean {
  const msg = String(err?.message || err?.hint || err || '').toLowerCase();
  return msg.includes('unregistered api key') || msg.includes('invalid api key');
}

function formatSupabaseErrorMessage(err: any, fallbackMsg: string): string {
  if (isInvalidApiKeyError(err)) {
    return 'API Key Supabase (SUPABASE_SERVICE_ROLE_KEY / VITE_SUPABASE_ANON_KEY) tidak terdaftar atau salah. Periksa Project Settings -> API Keys di Supabase lalu perbarui .env / Vercel.';
  }
  if (err?.code === '42501') {
    return 'Akses tabel Supabase diblokir Row-Level Security (RLS). Pastikan SUPABASE_SERVICE_ROLE_KEY menggunakan Secret/service_role key yang valid dari Supabase Dashboard.';
  }
  return err?.message || fallbackMsg;
}

async function runSupabase<T>(
  op: (client: SupabaseClient) => PromiseLike<{ data: T; error: any }>
): Promise<{ data: T; error: any }> {
  if (!supabase) {
    return { data: null as T, error: new Error('Supabase belum dikonfigurasi') };
  }
  let res = await op(supabase);
  if (res.error && isInvalidApiKeyError(res.error) && supabaseAnonFallback && supabase !== supabaseAnonFallback) {
    console.warn('[Database] SUPABASE_SERVICE_ROLE_KEY tidak terdaftar/valid. Beralih otomatis ke VITE_SUPABASE_ANON_KEY.');
    supabase = supabaseAnonFallback;
    res = await op(supabase);
  }
  return res;
}

function isMissingColumnError(err: any, columnName: string): boolean {
  const msg = String(err?.message || err?.details || '').toLowerCase();
  return (err?.code === '42703' || err?.code === 'PGRST204') && msg.includes(columnName.toLowerCase());
}

function inferKategori(order: Partial<Order>): KategoriLayanan {
  if (order.items && Array.isArray(order.items) && order.items.length > 1) return 'Campuran';
  if (order.items && Array.isArray(order.items) && order.items.length === 1) return order.items[0].kategori;
  if (order.kategori_layanan) return order.kategori_layanan;
  if (order.harga_per_kg && order.harga_per_kg === (settingsStore.harga_karpet || 15000)) return 'Karpet';
  if (order.harga_per_kg && order.harga_per_kg === (settingsStore.harga_sprei || 12000)) return 'Sprey';
  return 'Pakaian';
}

function getRateForCategory(cat: 'Pakaian' | 'Sprey' | 'Karpet', settings: Settings): number {
  if (cat === 'Sprey') return settings.harga_sprei || 12000;
  if (cat === 'Karpet') return settings.harga_karpet || 15000;
  return settings.harga_pakaian || settings.harga_per_kg || 6000;
}

function computeOrderTotalsFromItems(
  rawItems: Array<{ kategori: 'Pakaian' | 'Sprey' | 'Karpet'; berat: number; harga_per_kg?: number }>,
  settings: Settings
): {
  items: OrderItem[];
  berat: number;
  harga_per_kg: number;
  total_harga: number;
  kategori_layanan: KategoriLayanan;
} {
  const cleanItems: OrderItem[] = rawItems
    .filter((it) => it && Number(it.berat) > 0)
    .map((it) => {
      const b = Math.round(Number(it.berat) * 100) / 100;
      const rate = Number(it.harga_per_kg) > 0 ? Number(it.harga_per_kg) : getRateForCategory(it.kategori, settings);
      return {
        kategori: it.kategori,
        berat: b,
        harga_per_kg: rate,
        subtotal: Math.round(b * rate),
      };
    });

  const totalBerat = Math.round(cleanItems.reduce((s, it) => s + it.berat, 0) * 100) / 100;
  const totalHarga = cleanItems.reduce((s, it) => s + it.subtotal, 0);
  const kategori: KategoriLayanan =
    cleanItems.length > 1 ? 'Campuran' : (cleanItems[0]?.kategori || 'Pakaian');
  const avgRate = totalBerat > 0 ? Math.round(totalHarga / totalBerat) : getRateForCategory('Pakaian', settings);

  return {
    items: cleanItems,
    berat: totalBerat,
    harga_per_kg: cleanItems.length === 1 ? cleanItems[0].harga_per_kg : avgRate,
    total_harga: totalHarga,
    kategori_layanan: kategori,
  };
}

let settingsStore: Settings = {
  harga_per_kg: 6000,
  harga_pakaian: 6000,
  harga_sprei: 12000,
  harga_karpet: 15000,
  nama_laundry: 'Smart Laundry Express',
  alamat_laundry: 'Jl. Sukses Makmur No. 42, Jakarta',
  kontak_laundry: '081234567890',
  udp_port: Number(process.env.UDP_PORT) || 4210,
  device_id: 'scale-01',
  device_key: process.env.SCALE_DEVICE_KEY || 'smart-laundry-secret-key-2026',
  template_wa_konfirmasi: 'Halo {nama}, cucian {layanan} Anda ({berat} kg) sudah kami terima di {toko}. Invoice {invoice}. Total Rp {total}. Kami kabari saat selesai.',
  template_wa_selesai_pickup: 'Halo {nama}, laundry {layanan} Anda sudah Selesai dan siap diambil di {toko}. Total Rp {total}. Terima kasih.',
  template_wa_selesai_delivery: 'Halo {nama}, laundry {layanan} Anda sudah Selesai dan akan segera diantar ke {alamat}. Total Rp {total}.',
};

// Data awal untuk demonstrasi kasir
let ordersStore: Order[] = [
  {
    id: 'f87a1c32-b9e4-4fa9-a72c-1b77823e4101',
    kode_invoice: 'LDR-20261106-001',
    nama_pelanggan: 'Budi Santoso',
    nomor_wa: '081234567890',
    berat: 3.5,
    harga_per_kg: 6000,
    total_harga: 21000,
    status_cucian: 'Dicuci',
    opsi_pengambilan: 'Self Pick-up',
    alamat: '',
    status_pembayaran: 'Lunas',
    metode_pembayaran: 'QRIS',
    is_draft: false,
    created_at: new Date(Date.now() - 3600000 * 2).toISOString(),
    updated_at: new Date(Date.now() - 3600000 * 2).toISOString(),
  },
  {
    id: 'e49b821a-7b3f-4e08-9df5-a320c192bf02',
    kode_invoice: 'LDR-20261106-002',
    nama_pelanggan: 'Siti Rahmawati',
    nomor_wa: '085712345678',
    berat: 5.2,
    harga_per_kg: 6000,
    total_harga: 31200,
    status_cucian: 'Selesai',
    opsi_pengambilan: 'Delivery',
    alamat: 'Perumahan Griya Asri Blok B2 No. 14, Tebet',
    status_pembayaran: 'Belum Bayar',
    metode_pembayaran: null,
    is_draft: false,
    created_at: new Date(Date.now() - 3600000 * 5).toISOString(),
    updated_at: new Date(Date.now() - 3600000 * 1).toISOString(),
  },
  {
    id: 'c2098442-9fa3-43bb-a1a7-6e9389201f03',
    kode_invoice: 'LDR-20261106-003',
    nama_pelanggan: 'Andi Pratama',
    nomor_wa: '087899001122',
    berat: 2.1,
    harga_per_kg: 6000,
    total_harga: 12600,
    status_cucian: 'Diambil',
    opsi_pengambilan: 'Self Pick-up',
    alamat: '',
    status_pembayaran: 'Lunas',
    metode_pembayaran: 'Tunai',
    is_draft: false,
    created_at: new Date(Date.now() - 3600000 * 24).toISOString(),
    updated_at: new Date(Date.now() - 3600000 * 18).toISOString(),
  },
];

let notificationLogsStore: NotificationLog[] = [
  {
    id: 'log-001',
    order_id: 'e49b821a-7b3f-4e08-9df5-a320c192bf02',
    nomor_tujuan: '6285712345678',
    tipe: 'CUCIAN_SELESAI',
    pesan: 'Halo Siti Rahmawati, laundry Anda sudah Selesai dan akan segera diantar ke Perumahan Griya Asri Blok B2 No. 14, Tebet. Total Rp 31.200.',
    status: 'SENT',
    response_payload: { status: true, message: 'Message sent successfully' },
    retry_count: 0,
    created_at: new Date(Date.now() - 3600000 * 1).toISOString(),
  },
];

// ----------------------------------------------------------------------------
// DB SERVICE METHODS
// ----------------------------------------------------------------------------
async function insertOrderWithFallback(newOrder: Order): Promise<Order> {
  if (!isUsingSupabase || !supabase) return newOrder;

  const basePayload: any = {
    id: newOrder.id,
    kode_invoice: newOrder.kode_invoice,
    nama_pelanggan: newOrder.nama_pelanggan,
    nomor_wa: newOrder.nomor_wa,
    berat: newOrder.berat,
    harga_per_kg: newOrder.harga_per_kg,
    total_harga: newOrder.total_harga,
    status_cucian: newOrder.status_cucian,
    opsi_pengambilan: newOrder.opsi_pengambilan,
    alamat: newOrder.alamat,
    status_pembayaran: newOrder.status_pembayaran,
    is_draft: newOrder.is_draft,
    kategori_layanan: newOrder.kategori_layanan || 'Pakaian',
    ...(newOrder.items ? { items: newOrder.items } : {}),
  };

  let attemptPayload = { ...basePayload };

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const { data: inserted, error } = await runSupabase((client) =>
        client.from('orders').insert(attemptPayload).select().single()
      );

      if (!error && inserted) {
        return {
          ...newOrder,
          ...inserted,
          items: inserted.items || newOrder.items,
          kategori_layanan: inserted.kategori_layanan || newOrder.kategori_layanan || inferKategori(inserted),
        };
      }

      if (error) {
        if (isMissingColumnError(error, 'items') && 'items' in attemptPayload) {
          delete attemptPayload.items;
          continue;
        }
        if (isMissingColumnError(error, 'kategori_layanan') && 'kategori_layanan' in attemptPayload) {
          delete attemptPayload.kategori_layanan;
          continue;
        }
        if (error.code === '23505') {
          attemptPayload.kode_invoice = generateInvoiceCode();
          continue;
        }
        if (isNetworkFailure(error) && !isServerless) {
          console.warn('[DB] Offline / jaringan tidak tersedia, menyimpan sementara di in-memory:', error.message);
          return newOrder;
        }
        throw new Error(formatSupabaseErrorMessage(error, 'Gagal menyimpan order ke Supabase'));
      }
    } catch (err: any) {
      if (isNetworkFailure(err) && !isServerless) {
        console.warn('[DB] Offline / jaringan tidak tersedia, menyimpan sementara di in-memory:', err?.message);
        return newOrder;
      }
      throw err;
    }
  }

  return newOrder;
}

export const db = {
  // SETTINGS
  async getSettings(forceRefresh = false): Promise<Settings> {
    if (isUsingSupabase && supabase && (forceRefresh || Date.now() > settingsCacheExpiresAt)) {
      try {
        const { data, error } = await runSupabase((client) => client.from('settings').select('*'));
        if (!error && data) {
          const mapped: any = { ...settingsStore };
          for (const item of data) {
            if (item.key === 'harga_per_kg') mapped.harga_per_kg = Number(item.value);
            else if (item.key === 'harga_pakaian') mapped.harga_pakaian = Number(item.value);
            else if (item.key === 'harga_sprei') mapped.harga_sprei = Number(item.value);
            else if (item.key === 'harga_karpet') mapped.harga_karpet = Number(item.value);
            else if (item.key === 'nama_laundry') mapped.nama_laundry = item.value;
            else if (item.key === 'alamat_laundry') mapped.alamat_laundry = item.value;
            else if (item.key === 'kontak_laundry') mapped.kontak_laundry = item.value;
            else if (item.key === 'template_wa_konfirmasi') mapped.template_wa_konfirmasi = item.value;
            else if (item.key === 'template_wa_selesai_pickup') mapped.template_wa_selesai_pickup = item.value;
            else if (item.key === 'template_wa_selesai_delivery') mapped.template_wa_selesai_delivery = item.value;
          }
          settingsStore = mapped;
          settingsCacheExpiresAt = Date.now() + 30_000;
          return mapped;
        }
      } catch (err) {
        console.error('[DB] Gagal mengambil settings dari Supabase:', err);
      }
    }
    return settingsStore;
  },

  async updateSettings(updates: Partial<Settings>): Promise<Settings> {
    settingsStore = { ...settingsStore, ...updates };
    settingsCacheExpiresAt = Date.now() + 30_000;

    if (isUsingSupabase && supabase) {
      try {
        const keysToSave = [
          'harga_per_kg',
          'harga_pakaian',
          'harga_sprei',
          'harga_karpet',
          'nama_laundry',
          'alamat_laundry',
          'kontak_laundry',
          'template_wa_konfirmasi',
          'template_wa_selesai_pickup',
          'template_wa_selesai_delivery',
        ];

        const upsertRows = keysToSave
          .filter((k) => (updates as any)[k] !== undefined)
          .map((k) => ({ key: k, value: String((updates as any)[k]) }));

        if (upsertRows.length > 0) {
          await runSupabase((client) => client.from('settings').upsert(upsertRows));
        }
      } catch (err) {
        console.error('[DB] Gagal menyimpan settings ke Supabase:', err);
      }
    }

    return settingsStore;
  },

  // ORDERS
  async getAllOrders(): Promise<Order[]> {
    if (isUsingSupabase && supabase) {
      const { data, error } = await runSupabase((client) =>
        client.from('orders').select('*').order('created_at', { ascending: false })
      );

      if (!error && data) {
        const storeMap = new Map(ordersStore.map((o) => [o.id, o]));
        return (data as Order[]).map((o) => {
          const cached = storeMap.get(o.id);
          const mergedItems = o.items || cached?.items;
          return {
            ...o,
            ...(mergedItems ? { items: mergedItems } : {}),
            kategori_layanan: inferKategori({ ...o, items: mergedItems, kategori_layanan: o.kategori_layanan || cached?.kategori_layanan }),
          };
        });
      }

      if (error) {
        if (isNetworkFailure(error) && !isServerless) {
          console.warn('[DB] Offline / jaringan tidak tersedia, memakai in-memory orders:', error.message);
        } else {
          console.error('[DB] Gagal query orders dari Supabase:', error);
          throw new Error(formatSupabaseErrorMessage(error, 'Gagal memuat riwayat order dari Supabase'));
        }
      }
    }
    // Sort descending by created_at
    return [...ordersStore].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
  },

  async getOrderById(id: string): Promise<Order | null> {
    if (isUsingSupabase && supabase) {
      try {
        const { data, error } = await runSupabase((client) =>
          client.from('orders').select('*').eq('id', id).single()
        );
        if (!error && data) {
          const order = data as Order;
          const cached = ordersStore.find((o) => o.id === id);
          const mergedItems = order.items || cached?.items;
          return {
            ...order,
            ...(mergedItems ? { items: mergedItems } : {}),
            kategori_layanan: inferKategori({ ...order, items: mergedItems, kategori_layanan: order.kategori_layanan || cached?.kategori_layanan }),
          };
        }
      } catch (err) {
        console.error('[DB] Gagal query order by id dari Supabase:', err);
      }
    }
    return ordersStore.find((o) => o.id === id) || null;
  },

  async createOrder(data: {
    berat: number;
    kategori_layanan?: KategoriLayanan;
    harga_per_kg?: number;
    total_harga?: number;
    items?: OrderItem[];
    nama_pelanggan?: string;
    nomor_wa?: string;
    opsi_pengambilan?: 'Self Pick-up' | 'Delivery';
    alamat?: string;
    is_draft?: boolean;
  }): Promise<Order> {
    const settings = await this.getSettings();
    let kategori: KategoriLayanan = data.kategori_layanan || 'Pakaian';
    let roundedBerat = Math.round(data.berat * 100) / 100;
    let hargaPerKg = data.harga_per_kg;
    let totalHarga = 0;
    let normalizedItems: OrderItem[] | undefined = undefined;

    if (Array.isArray(data.items) && data.items.length > 0) {
      const computed = computeOrderTotalsFromItems(data.items, settings);
      normalizedItems = computed.items;
      roundedBerat = computed.berat;
      hargaPerKg = computed.harga_per_kg;
      totalHarga = computed.total_harga;
      kategori = computed.kategori_layanan;
    } else {
      const singleCat = kategori === 'Campuran' ? 'Pakaian' : kategori;
      if (!hargaPerKg || isNaN(hargaPerKg)) {
        hargaPerKg = getRateForCategory(singleCat, settings);
      }
      totalHarga = Math.round(roundedBerat * hargaPerKg);
    }

    const newOrder: Order = {
      id: crypto.randomUUID(),
      kode_invoice: generateInvoiceCode(),
      nama_pelanggan: data.nama_pelanggan?.trim() || 'Pelanggan Baru',
      nomor_wa: data.nomor_wa?.trim() || '',
      berat: roundedBerat,
      harga_per_kg: hargaPerKg || 6000,
      total_harga: totalHarga,
      status_cucian: 'Menunggu',
      opsi_pengambilan: data.opsi_pengambilan || 'Self Pick-up',
      alamat: data.alamat?.trim() || '',
      status_pembayaran: 'Belum Bayar',
      metode_pembayaran: null,
      kategori_layanan: kategori,
      ...(normalizedItems ? { items: normalizedItems } : {}),
      is_draft: data.is_draft ?? false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const saved = await insertOrderWithFallback(newOrder);
    ordersStore = [saved, ...ordersStore.filter((o) => o.id !== saved.id)];
    return saved;
  },

  async createDraftOrder(berat: number, kategori: 'Pakaian' | 'Sprey' | 'Karpet' = 'Pakaian'): Promise<Order> {
    return this.createOrder({
      berat,
      kategori_layanan: kategori,
      is_draft: true,
    });
  },

  async updateOrder(id: string, updates: Partial<Order>): Promise<Order | null> {
    let current = ordersStore.find((o) => o.id === id) || null;
    if (!current && isUsingSupabase && supabase) {
      current = await this.getOrderById(id);
    }
    if (!current) return null;

    const settings = await this.getSettings();
    const updated: Order = {
      ...current,
      ...updates,
      updated_at: new Date().toISOString(),
    };

    // Jika items campuran dikirim, hitung total dari rincian item
    if (Array.isArray(updates.items) && updates.items.length > 0) {
      const computed = computeOrderTotalsFromItems(updates.items, settings);
      updated.items = computed.items;
      updated.berat = computed.berat;
      updated.harga_per_kg = computed.harga_per_kg;
      updated.total_harga = computed.total_harga;
      updated.kategori_layanan = computed.kategori_layanan;
    } else if (updates.berat !== undefined || updates.harga_per_kg !== undefined) {
      const b = updates.berat ?? current.berat;
      const h = updates.harga_per_kg ?? current.harga_per_kg;
      updated.total_harga = Math.round(b * h);
      if (updates.items !== undefined) {
        updated.items = updates.items;
      }
    }

    const idx = ordersStore.findIndex((o) => o.id === id);
    if (idx !== -1) {
      ordersStore[idx] = updated;
    } else {
      ordersStore.unshift(updated);
    }

    if (isUsingSupabase && supabase) {
      const payload: any = {};
      const safeColumns = [
        'nama_pelanggan',
        'nomor_wa',
        'berat',
        'harga_per_kg',
        'total_harga',
        'status_cucian',
        'opsi_pengambilan',
        'alamat',
        'status_pembayaran',
        'metode_pembayaran',
        'kategori_layanan',
        'items',
        'is_draft',
      ];
      for (const col of safeColumns) {
        if ((updated as any)[col] !== undefined && ((updates as any)[col] !== undefined || (Array.isArray(updates.items) && ['berat', 'harga_per_kg', 'total_harga', 'kategori_layanan', 'items'].includes(col)))) {
          payload[col] = (updated as any)[col];
        }
      }
      if (updates.berat !== undefined || updates.harga_per_kg !== undefined) {
        payload.total_harga = updated.total_harga;
      }
      payload.updated_at = updated.updated_at;

      try {
        let row: any = null;
        let error: any = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          const res = await runSupabase((client) =>
            client.from('orders').update(payload).eq('id', id).select().single()
          );
          row = res.data;
          error = res.error;
          if (!error) break;
          if (isMissingColumnError(error, 'items') && 'items' in payload) {
            delete payload.items;
            continue;
          }
          if (isMissingColumnError(error, 'kategori_layanan') && 'kategori_layanan' in payload) {
            delete payload.kategori_layanan;
            continue;
          }
          break;
        }

        if (error) {
          if (isNetworkFailure(error) && !isServerless) {
            return updated;
          }
          throw new Error(formatSupabaseErrorMessage(error, 'Gagal memperbarui order di Supabase'));
        }

        if (row) {
          return {
            ...updated,
            ...row,
            items: row.items || updated.items,
            kategori_layanan: updates.kategori_layanan || updated.kategori_layanan || row.kategori_layanan || inferKategori(row),
          };
        }
      } catch (err: any) {
        if (isNetworkFailure(err) && !isServerless) {
          return updated;
        }
        throw err;
      }
    }

    return updated;
  },

  async deleteOrder(id: string): Promise<boolean> {
    const idx = ordersStore.findIndex((o) => o.id === id);
    if (idx !== -1) {
      ordersStore.splice(idx, 1);
    }

    if (isUsingSupabase && supabase) {
      try {
        const { error } = await runSupabase((client) =>
          client.from('orders').delete().eq('id', id)
        );
        if (error) {
          if (isNetworkFailure(error) && !isServerless) return idx !== -1;
          throw new Error(formatSupabaseErrorMessage(error, 'Gagal menghapus order di Supabase'));
        }
        return true;
      } catch (err: any) {
        if (isNetworkFailure(err) && !isServerless) return idx !== -1;
        throw err;
      }
    }
    return idx !== -1;
  },

  // NOTIFICATION LOGS
  async addNotificationLog(log: Omit<NotificationLog, 'id' | 'created_at'>): Promise<NotificationLog> {
    const newLog: NotificationLog = {
      ...log,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
    };
    notificationLogsStore.unshift(newLog);

    if (isUsingSupabase && supabase) {
      try {
        await runSupabase((client) => client.from('notification_logs').insert(newLog));
      } catch (err) {
        console.error('[DB] Gagal mencatat notification_logs di Supabase:', err);
      }
    }

    return newLog;
  },

  async getNotificationLogs(): Promise<NotificationLog[]> {
    if (isUsingSupabase && supabase) {
      try {
        const { data, error } = await runSupabase((client) =>
          client.from('notification_logs').select('*').order('created_at', { ascending: false })
        );
        if (!error && data) return data as NotificationLog[];
      } catch (err) {
        console.error('[DB] Gagal query notification logs:', err);
      }
    }
    return notificationLogsStore;
  },

  // IOT SCALE STATE (Sinkronisasi HTTP timbangan lintas container Vercel)
  async getScaleState(): Promise<{
    currentWeight: number;
    isStable: boolean;
    lastSeen: string | null;
    deviceId: string;
    rssi?: number;
    hasCreatedOrderForCurrentLoad: boolean;
    tarePending: boolean;
  }> {
    const defaultState = scaleStateStore;
    if (isUsingSupabase && supabase) {
      try {
        const { data, error } = await runSupabase((client) =>
          client.from('settings').select('value').eq('key', 'iot_scale_state').maybeSingle()
        );
        if (!error && data?.value) {
          const parsed = JSON.parse(data.value);
          scaleStateStore = { ...defaultState, ...parsed };
          return scaleStateStore;
        }
      } catch (err) {
        console.warn('[DB] Gagal membaca iot_scale_state:', err);
      }
    }
    return scaleStateStore;
  },

  async saveScaleState(nextState: {
    currentWeight: number;
    isStable: boolean;
    lastSeen: string | null;
    deviceId: string;
    rssi?: number;
    hasCreatedOrderForCurrentLoad: boolean;
    tarePending: boolean;
  }): Promise<void> {
    scaleStateStore = nextState;
    if (isUsingSupabase && supabase) {
      try {
        await runSupabase((client) =>
          client.from('settings').upsert({
            key: 'iot_scale_state',
            value: JSON.stringify(nextState),
          })
        );
      } catch (err) {
        console.warn('[DB] Gagal menyimpan iot_scale_state:', err);
      }
    }
  },
};

let scaleStateStore: {
  currentWeight: number;
  isStable: boolean;
  lastSeen: string | null;
  deviceId: string;
  rssi?: number;
  hasCreatedOrderForCurrentLoad: boolean;
  tarePending: boolean;
} = {
  currentWeight: 0,
  isStable: false,
  lastSeen: null,
  deviceId: 'scale-01',
  hasCreatedOrderForCurrentLoad: false,
  tarePending: false,
};
