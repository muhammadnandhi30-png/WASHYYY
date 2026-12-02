/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Router } from 'express';
import { db, isUsingSupabase } from './db.js';
import { fonnteService } from './fonnteService.js';
import { scaleDetector } from './scaleDetector.js';
import { sendTareCommandToESP32 } from './udpListener.js';
import { Server as SocketIOServer } from 'socket.io';

export function createApiRouter(io: SocketIOServer) {
  const router = Router();

  // --------------------------------------------------------------------------
  // 1. ORDERS ENDPOINTS
  // --------------------------------------------------------------------------

  // GET /api/orders - Ambil semua order
  router.get('/orders', async (req, res) => {
    try {
      const orders = await db.getAllOrders();
      res.json({ success: true, data: orders });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/orders/:id - Ambil detail 1 order
  router.get('/orders/:id', async (req, res) => {
    try {
      const order = await db.getOrderById(req.params.id);
      if (!order) return res.status(404).json({ success: false, error: 'Order tidak ditemukan' });
      res.json({ success: true, data: order });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/orders - Buat order manual
  router.post('/orders', async (req, res) => {
    try {
      const { berat, nama_pelanggan, nomor_wa, opsi_pengambilan, alamat, kategori_layanan, harga_per_kg, total_harga, items, is_draft } = req.body;
      const parsedWeight = parseFloat(berat);
      if (isNaN(parsedWeight) || parsedWeight <= 0) {
        return res.status(400).json({ success: false, error: 'Berat harus berupa angka positif' });
      }

      const order = await db.createOrder({
        berat: parsedWeight,
        nama_pelanggan,
        nomor_wa,
        opsi_pengambilan,
        alamat,
        kategori_layanan,
        harga_per_kg: harga_per_kg !== undefined && !isNaN(parseFloat(harga_per_kg)) ? parseFloat(harga_per_kg) : undefined,
        total_harga: total_harga !== undefined && !isNaN(parseFloat(total_harga)) ? parseFloat(total_harga) : undefined,
        items: Array.isArray(items) ? items : undefined,
        is_draft: is_draft ?? false,
      });

      // Emit event socket
      io.emit('order:created', order);

      // Await pengiriman WA agar langsung terkirim tuntas sebelum serverless response selesai
      let waResult: any = null;
      if (order.is_draft === false && order.nomor_wa && order.nomor_wa.trim().length >= 8) {
        waResult = await fonnteService.sendOrderConfirmation(order).catch((err) => {
          console.error('[Fonnte] Error:', err);
          return { success: false, error: err?.message || 'Gagal mengirim WA' };
        });
      }

      res.status(201).json({ success: true, data: order, waResult });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // PATCH /api/orders/:id - Lengkapi data pelanggan dari pop-up
  router.patch('/orders/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const { nama_pelanggan, nomor_wa, opsi_pengambilan, alamat, berat, is_draft, kategori_layanan, harga_per_kg, total_harga, items } = req.body;

      // Validasi alamat bila opsi Delivery
      if (opsi_pengambilan === 'Delivery' && (!alamat || alamat.trim().length === 0)) {
        return res.status(400).json({
          success: false,
          error: 'Alamat pengantaran wajib diisi jika memilih opsi Delivery',
        });
      }

      const updates: any = {};
      if (nama_pelanggan !== undefined) updates.nama_pelanggan = nama_pelanggan;
      if (nomor_wa !== undefined) updates.nomor_wa = nomor_wa;
      if (opsi_pengambilan !== undefined) updates.opsi_pengambilan = opsi_pengambilan;
      if (alamat !== undefined) updates.alamat = alamat;
      if (berat !== undefined) updates.berat = parseFloat(berat);
      if (is_draft !== undefined) updates.is_draft = is_draft;
      if (kategori_layanan !== undefined) updates.kategori_layanan = kategori_layanan;
      if (harga_per_kg !== undefined && !isNaN(parseFloat(harga_per_kg))) {
        updates.harga_per_kg = parseFloat(harga_per_kg);
      }
      if (total_harga !== undefined && !isNaN(parseFloat(total_harga))) {
        updates.total_harga = parseFloat(total_harga);
      }
      if (Array.isArray(items)) updates.items = items;

      const order = await db.updateOrder(id, updates);
      if (!order) return res.status(404).json({ success: false, error: 'Order tidak ditemukan' });

      // Emit socket order:updated
      io.emit('order:updated', order);

      // Await pengiriman WA konfirmasi agar tidak terhenti di Vercel Serverless
      let waResult: any = null;
      if (updates.is_draft === false && order.nomor_wa && order.nomor_wa.trim().length >= 8) {
        waResult = await fonnteService.sendOrderConfirmation(order).catch((err) => {
          console.error('[Fonnte] Error:', err);
          return { success: false, error: err?.message || 'Gagal mengirim WA' };
        });
      }

      res.json({ success: true, data: order, waResult });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // PATCH /api/orders/:id/status - Ubah status cucian (Menunggu | Dicuci | Selesai | Diambil)
  router.patch('/orders/:id/status', async (req, res) => {
    try {
      const { id } = req.params;
      const { status_cucian } = req.body;

      const allowedStatuses = ['Menunggu', 'Dicuci', 'Selesai', 'Diambil'];
      if (!allowedStatuses.includes(status_cucian)) {
        return res.status(400).json({ success: false, error: 'Status cucian tidak valid' });
      }

      const prevOrder = await db.getOrderById(id);
      if (!prevOrder) return res.status(404).json({ success: false, error: 'Order tidak ditemukan' });

      const updated = await db.updateOrder(id, { status_cucian });
      if (!updated) return res.status(404).json({ success: false, error: 'Gagal memperbarui status' });

      // Broadcast update ke client
      io.emit('order:updated', updated);

      // Jika status berubah menjadi "Selesai", kirim notifikasi WA otomatis via Fonnte (await agar instan di Vercel!)
      let waResult: any = null;
      if (status_cucian === 'Selesai' && prevOrder.status_cucian !== 'Selesai') {
        if (updated.nomor_wa && updated.nomor_wa.trim().length >= 8) {
          console.log(`[Status] Order ${updated.kode_invoice} Selesai. Memicu notifikasi WA...`);
          waResult = await fonnteService.sendOrderCompleted(updated).catch((err) => {
            console.error('[Fonnte] Error:', err);
            return { success: false, error: err?.message || 'Gagal mengirim WA' };
          });
        } else {
          console.log(`[Status] Order ${updated.kode_invoice} Selesai tanpa nomor WA.`);
        }
      }

      res.json({ success: true, data: updated, waResult });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // PATCH /api/orders/:id/payment - Tandai pembayaran (Belum Bayar | Lunas) & metode
  router.patch('/orders/:id/payment', async (req, res) => {
    try {
      const { id } = req.params;
      const { status_pembayaran, metode_pembayaran } = req.body;

      const allowedPaymentStatuses = ['Belum Bayar', 'Lunas'];
      if (!allowedPaymentStatuses.includes(status_pembayaran)) {
        return res.status(400).json({ success: false, error: 'Status pembayaran tidak valid' });
      }

      if (status_pembayaran === 'Lunas' && !metode_pembayaran) {
        return res.status(400).json({
          success: false,
          error: 'Pilih metode pembayaran (Tunai / Transfer / QRIS) saat menandai lunas',
        });
      }

      const updated = await db.updateOrder(id, {
        status_pembayaran,
        metode_pembayaran: status_pembayaran === 'Lunas' ? metode_pembayaran : null,
      });

      if (!updated) return res.status(404).json({ success: false, error: 'Order tidak ditemukan' });

      io.emit('order:updated', updated);
      res.json({ success: true, data: updated });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/orders/:id/resend-wa - Kirim ulang notifikasi WhatsApp secara manual
  router.post('/orders/:id/resend-wa', async (req, res) => {
    try {
      const { id } = req.params;
      const order = await db.getOrderById(id);
      if (!order) return res.status(404).json({ success: false, error: 'Order tidak ditemukan' });

      if (!order.nomor_wa) {
        return res.status(400).json({ success: false, error: 'Nomor WhatsApp pelanggan belum diisi' });
      }

      let result;
      if (order.status_cucian === 'Selesai' || order.status_cucian === 'Diambil') {
        result = await fonnteService.sendOrderCompleted(order);
      } else {
        result = await fonnteService.sendOrderConfirmation(order);
      }

      res.json({ success: result.success, data: result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // DELETE /api/orders/:id - Hapus order
  router.delete('/orders/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const success = await db.deleteOrder(id);
      if (!success) return res.status(404).json({ success: false, error: 'Order tidak ditemukan' });
      io.emit('order:deleted', { id });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 2. SETTINGS ENDPOINTS
  // --------------------------------------------------------------------------
  router.get('/settings', async (req, res) => {
    try {
      const settings = await db.getSettings();
      res.json({
        success: true,
        data: settings,
        system: {
          isUsingSupabase,
          hasFonnteToken: Boolean(process.env.FONNTE_API_TOKEN && process.env.FONNTE_API_TOKEN !== 'your_fonnte_token_here'),
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.put('/settings', async (req, res) => {
    try {
      const {
        harga_per_kg,
        harga_pakaian,
        harga_sprei,
        harga_karpet,
        nama_laundry,
        alamat_laundry,
        kontak_laundry,
        template_wa_konfirmasi,
        template_wa_selesai_pickup,
        template_wa_selesai_delivery,
      } = req.body;

      const updates: any = {};
      if (harga_per_kg !== undefined) {
        const p = parseFloat(harga_per_kg);
        if (isNaN(p) || p < 0) return res.status(400).json({ success: false, error: 'Harga harus berupa angka valid' });
        updates.harga_per_kg = p;
      }
      if (harga_pakaian !== undefined) {
        const p = parseFloat(harga_pakaian);
        if (!isNaN(p) && p >= 0) updates.harga_pakaian = p;
      }
      if (harga_sprei !== undefined) {
        const p = parseFloat(harga_sprei);
        if (!isNaN(p) && p >= 0) updates.harga_sprei = p;
      }
      if (harga_karpet !== undefined) {
        const p = parseFloat(harga_karpet);
        if (!isNaN(p) && p >= 0) updates.harga_karpet = p;
      }
      if (nama_laundry !== undefined) updates.nama_laundry = nama_laundry;
      if (alamat_laundry !== undefined) updates.alamat_laundry = alamat_laundry;
      if (kontak_laundry !== undefined) updates.kontak_laundry = kontak_laundry;
      if (template_wa_konfirmasi !== undefined) updates.template_wa_konfirmasi = template_wa_konfirmasi;
      if (template_wa_selesai_pickup !== undefined) updates.template_wa_selesai_pickup = template_wa_selesai_pickup;
      if (template_wa_selesai_delivery !== undefined) updates.template_wa_selesai_delivery = template_wa_selesai_delivery;

      const updated = await db.updateSettings(updates);
      io.emit('settings:updated', updated);
      res.json({ success: true, data: updated });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 3. SCALE & IOT ENDPOINTS (UDP Lokal & HTTP Direct untuk Vercel/Cloud)
  // --------------------------------------------------------------------------
  router.get('/scale/status', async (req, res) => {
    try {
      const localStatus = scaleDetector.getStatus();
      const persisted = await db.getScaleState();

      const localTime = localStatus.lastSeen ? new Date(localStatus.lastSeen).getTime() : 0;
      const persistedTime = persisted.lastSeen ? new Date(persisted.lastSeen).getTime() : 0;

      if (localTime >= persistedTime && localTime > 0) {
        return res.json({ success: true, data: localStatus });
      }

      const isOnline = persistedTime > 0 && Date.now() - persistedTime < 8000;
      return res.json({
        success: true,
        data: {
          online: isOnline,
          lastSeen: persisted.lastSeen,
          currentWeight: persisted.currentWeight,
          isStable: persisted.isStable,
          deviceId: persisted.deviceId || 'scale-01',
          rssi: persisted.rssi,
        },
      });
    } catch (err: any) {
      res.json({ success: true, data: scaleDetector.getStatus() });
    }
  });

  router.post('/scale/tare', async (req, res) => {
    sendTareCommandToESP32();
    try {
      const current = await db.getScaleState();
      await db.saveScaleState({
        ...current,
        currentWeight: 0,
        isStable: false,
        hasCreatedOrderForCurrentLoad: false,
        tarePending: true,
      });
    } catch (err) {
      console.warn('[Scale Tare] Gagal menyimpan status tare ke database:', err);
    }
    res.json({ success: true, message: 'Timbangan di-tare ke 0 kg' });
  });

  // Endpoint HTTP POST langsung untuk ESP32 ke Vercel / Cloud / Server Lokal
  router.post('/scale/weight', async (req, res) => {
    try {
      const { device_id, key, weight, stable, rssi, force_order } = req.body || {};
      const expectedKey = process.env.SCALE_DEVICE_KEY || 'smart-laundry-secret-key-2026';

      if (key !== expectedKey) {
        return res.status(401).json({
          success: false,
          error: 'Device key tidak cocok (periksa SCALE_DEVICE_KEY)',
        });
      }

      const parsedWeight = Math.max(0, Math.round((parseFloat(weight) || 0) * 100) / 100);
      const isStable = Boolean(stable);
      const devId = String(device_id || 'scale-01');
      const nowIso = new Date().toISOString();

      const prevState = await db.getScaleState();
      const shouldTare = Boolean(prevState.tarePending);

      let hasCreatedOrder = Boolean(prevState.hasCreatedOrderForCurrentLoad);
      let createdOrder: any = null;

      if (parsedWeight < 0.05) {
        hasCreatedOrder = false;
      } else if (isStable && parsedWeight >= 0.1 && (Boolean(force_order) || !hasCreatedOrder)) {
        hasCreatedOrder = true;
        createdOrder = await db.createDraftOrder(parsedWeight);
        io.emit('order:created', createdOrder);
      }

      // Sinkronisasi ke socket lokal bila berjalan di server Node.js non-serverless
      io.emit('weight:update', {
        weight: parsedWeight,
        stable: isStable,
        online: true,
        deviceId: devId,
        timestamp: nowIso,
      });

      await db.saveScaleState({
        currentWeight: parsedWeight,
        isStable,
        lastSeen: nowIso,
        deviceId: devId,
        rssi: typeof rssi === 'number' ? rssi : prevState.rssi,
        hasCreatedOrderForCurrentLoad: hasCreatedOrder,
        tarePending: false,
      });

      res.json({
        success: true,
        tare: shouldTare,
        weight: parsedWeight,
        auto_order_created: Boolean(createdOrder),
        invoice: createdOrder?.kode_invoice || null,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Endpoint simulator untuk menguji ESP32 langsung dari UI web tanpa hardware fisik
  router.post('/scale/simulate', async (req, res) => {
    try {
      const { weight, stable, device_id } = req.body;
      const parsedWeight = parseFloat(weight);

      await scaleDetector.processPacket({
        device_id: device_id || 'scale-01',
        key: process.env.SCALE_DEVICE_KEY || 'smart-laundry-secret-key-2026',
        weight: isNaN(parsedWeight) ? 0 : parsedWeight,
        stable: Boolean(stable),
        rssi: -58,
      });

      res.json({
        success: true,
        message: 'Data simulasi timbangan diterima',
        status: scaleDetector.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 4. NOTIFICATION LOGS ENDPOINT
  // --------------------------------------------------------------------------
  router.get('/notification-logs', async (req, res) => {
    try {
      const logs = await db.getNotificationLogs();
      res.json({ success: true, data: logs });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
