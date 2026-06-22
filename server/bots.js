// bots.js — Hafif bot davranışı. Botlar her tick değil, periyodik olarak hedef seçer
// (performans için: pathfinding YOK, sadece ucuz heuristik nokta seçimi).

const RETARGET_INTERVAL_TICKS = 28; // ~2.8 saniye (10 tick/sn varsayımıyla)

class BotController {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.lastRetarget = new Map(); // slotId -> tick
  }

  /**
   * Botların hedeflerini günceller. Sadece zamanı gelen botlar için çalışır (ucuz).
   * @param sim GameSimulation
   * @param botSlotIds bot olan slot id listesi
   * @param tickCount şu anki tick sayacı
   */
  update(sim, botSlotIds, tickCount) {
    for (const slotId of botSlotIds) {
      if (!sim.alive.get(slotId)) continue;
      const last = this.lastRetarget.get(slotId) ?? -9999;
      if (tickCount - last < RETARGET_INTERVAL_TICKS) continue;
      this.lastRetarget.set(slotId, tickCount);

      const borderSet = sim.borderSets.get(slotId);
      if (!borderSet || borderSet.size === 0) continue;

      // Sınır hücrelerinden rastgele birini referans al, ondan biraz öteye hedef koy.
      // Bu, botun "dışa doğru" büyümesini sağlar; ağır hesaplama gerektirmez.
      const sample = this._sampleFromSet(borderSet);
      const sx = sample % this.width;
      const sy = (sample / this.width) | 0;

      // %70 ihtimalle dışa doğru rastgele bir yönde devam, %30 ihtimalle haritada tamamen
      // rastgele bir nokta (keşif / sıkışmayı önleme)
      let tx, ty;
      if (Math.random() < 0.7) {
        const angle = Math.random() * Math.PI * 2;
        const dist = 15 + Math.random() * 25;
        tx = sx + Math.cos(angle) * dist;
        ty = sy + Math.sin(angle) * dist;
      } else {
        tx = Math.random() * this.width;
        ty = Math.random() * this.height;
      }

      sim.setTarget(slotId, tx, ty);
    }
  }

  _sampleFromSet(set) {
    const n = (Math.random() * set.size) | 0;
    let i = 0;
    for (const v of set) {
      if (i === n) return v;
      i++;
    }
    // fallback (teorik olarak buraya düşmemeli)
    return set.values().next().value;
  }

  removeBot(slotId) {
    this.lastRetarget.delete(slotId);
  }
}

module.exports = { BotController, RETARGET_INTERVAL_TICKS };
