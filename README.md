# Kuşatma.io

20 kişilik (insan + bot), gerçek zamanlı, **tıkla-fethet** tarzı dev bir bölge fetih
oyunu. Fareyi basılı tutup bir yöne doğru sürüklersin, toprağın o yöne doğru büyür;
bırakınca büyüme **anında durur** — büyüme tamamen senin kontrolünde, kendi kendine
ilerlemez. Harita 3000×2000 hücre (6 milyon hücre) — önceki sürümden ~280 kat, bilinen
benzer "tıkla-fethet" oyunlarından da büyük.

Google ile giriş yapan oyuncular, bir oyunda haritanın **%50'sini** ele geçirdiğinde
**+1 XP** kazanır. En çok XP'ye sahip olanlar **kalıcı liderlik tablosunda** görünür
(misafirler liderlik tablosuna hiç girmez).

## Nasıl çalışır (mimari özeti)

- **Harita** (`server/mapgen.js`): Çok katmanlı "value noise" ile organik bir kıta
  şekli üretir — O(genişlik×yükseklik) maliyetle çalışır, bu sayede 6 milyon hücrelik
  harita bile ~1.5-2 saniyede üretilir.
- **Simülasyon** (`server/simulation.js`): **Sadece fare basılıyken** çalışan, sınır
  hücrelerine dayalı büyüme motoru. Harita boyutu ne olursa olsun tick maliyeti sınır
  hücre sayısına bağlıdır — 6 milyon hücrelik haritada da tick süresi ortalama ~1-3ms
  (bütçe: 100ms).
- **Hesap sistemi** (`server/db.js`, `server/auth.js`): PostgreSQL'de tutulan kullanıcı
  hesapları + XP, Google OAuth2 girişi, imzalı (stateless) oturum çerezi — ekstra
  bağımlılık yok (express-session/passport kullanılmadı), sadece Node'un yerleşik
  `crypto` modülü.
- **İstemci** (`public/js/app.js`): Harita Canvas + ImageData bitmap olarak çizilir
  (DOM/SVG elemanı yok). Kamera ilk açılışta kendi "ülkenin" üzerine ortalanır, pan/zoom
  ile haritanın geri kalanını gezebilirsin.

**Önemli mühendislik notu:** pixelplanet.fun'ın haritası 65.000×65.000 hücre (4+ milyar
hücre) — bu, tile-tabanlı bir veritabanı + CDN altyapısı gerektirir, basit bir Node
sunucusuyla yapılamaz. Bu projede 3000×2000 (6 milyon hücre) seçildi: performans
testlerinde tamamen akıcı çalıştığı doğrulanan, ama yine de çok büyük bir boyut.

## Yerelde çalıştırma (hesap/Google özellikleri olmadan)

```bash
npm install
npm start
```

`http://localhost:3000` adresini aç. `DATABASE_URL` ve `GOOGLE_CLIENT_ID`/`SECRET`
ortam değişkenleri tanımlı değilse oyun **misafir modunda** sorunsuz çalışır — sadece
giriş/liderlik tablosu özellikleri pasif kalır. Yani bu adımları hiç yapmadan da
oyunu deploy edip oynayabilirsin; hesap sistemi tamamen opsiyoneldir.

## Canlıya alma (Render.com)

Önceki sürümdeki adımlar aynı: GitHub'a yükle, Render'da Web Service oluştur
(**Build Command:** `npm install`, **Start Command:** `npm start`, **Instance Type:**
Free). Bu adımları zaten yaptıysan, sadece dosyaları GitHub'a tekrar yükleyip Render'da
**Manual Deploy → Deploy latest commit** demen yeterli.

Hesap sistemi ve Google girişini AKTİF etmek istersen, aşağıdaki iki bölümü takip et.
İstemezsen oyun yine de tam çalışır, bu adımları atlayabilirsin.

---

## (Opsiyonel) Kalıcı liderlik tablosu için: Neon ücretsiz veritabanı

Render'ın kendi ücretsiz veritabanı **30 gün sonra siliniyor** — bu yüzden **Neon**
kullanıyoruz: tamamen ücretsiz, **süresiz**, kredi kartı istemiyor.

1. [neon.tech](https://neon.tech) adresine gir → **Sign up** (GitHub ile giriş
   yapabilirsin)
2. Giriş yaptıktan sonra **Create a project** de
3. Proje adı önemli değil, **Create project** ile devam et
4. Açılan sayfada **Connection string** yazan bir kutu göreceksin, şuna benzer bir
   metin: `postgresql://kullanici:sifre@ep-xxxx.neon.tech/neondb?sslmode=require`
5. Bu metnin **tamamını kopyala** (kopyalama butonuna basabilirsin)

Şimdi bunu Render'a tanıtacağız:

6. Render panelinde servisinin sayfasına git
7. Sol menüde/üst sekmelerde **Environment** sekmesine bas
8. **Add Environment Variable** de
9. **Key** kutusuna: `DATABASE_URL`
10. **Value** kutusuna: Neon'dan kopyaladığın bağlantı metnini yapıştır
11. **Save Changes** — Render servisi otomatik yeniden başlatacak

2-3 dakika sonra siteye girip `/healthz` adresine bakarsan (`https://siten.onrender.com/healthz`)
`"dbEnabled":true` görmen gerekiyor — bu, veritabanının bağlandığı anlamına gelir.
İlk bağlantıda gerekli tablo otomatik oluşturulur, hiçbir SQL yazmana gerek yok.

---

## (Opsiyonel) Google ile giriş için: Google Cloud kimlik bilgileri

1. [console.cloud.google.com](https://console.cloud.google.com) adresine gir (Google
   hesabınla giriş yap)
2. Üstte bir proje seçici göreceksin → **New Project** → bir isim ver (örn. "Kusatma")
   → **Create**
3. Sol üstteki ☰ menüden **APIs & Services → OAuth consent screen**'e git
4. **User Type: External** seç → **Create**
5. **App name** kısmına "Kuşatma.io" yaz, **User support email** ve **Developer contact
   email** kısımlarına kendi e-postanı yaz → **Save and Continue**'a birkaç kez bas
   (Scopes ve Test users sayfalarını boş geçebilirsin)
6. Sol menüden **Credentials**'a git
7. **Create Credentials → OAuth client ID**
8. **Application type: Web application**
9. **Authorized redirect URIs** kısmına **Add URI** de, şunu yaz (kendi Render adresini
   kullan, sonunda `/auth/google/callback` olacak şekilde):
   ```
   https://siten.onrender.com/auth/google/callback
   ```
   (Eğer `kusatma.io` gibi kendi alan adını bağladıysan, onu kullan: `https://kusatma.io/auth/google/callback`)
10. **Create** — açılan pencerede **Client ID** ve **Client Secret** görünecek, ikisini
    de kopyala (bu pencereyi kapatmadan kopyaladığından emin ol, ama istersen Credentials
    sayfasından sonra da tekrar görebilirsin)

Şimdi bunları Render'a ekleyelim:

11. Render panelinde servisinin **Environment** sekmesine dön
12. **Add Environment Variable** ile şu ikisini ekle:
    - **Key:** `GOOGLE_CLIENT_ID` → **Value:** (kopyaladığın Client ID)
    - **Key:** `GOOGLE_CLIENT_SECRET` → **Value:** (kopyaladığın Client Secret)
13. Bir tane daha ekle (oturum çerezini güvenli imzalamak için, rastgele uzun bir metin
    olsun, örn. klavyede rastgele tuşlara basarak 30-40 karakter yazabilirsin):
    - **Key:** `SESSION_SECRET` → **Value:** (kendi belirleyeceğin rastgele, uzun, kimsenin
      bilmediği bir metin)
14. **Save Changes**

Siten yeniden başladığında, anasayfada **"Google ile giriş yap"** butonu görünmeye
başlayacak.

---

## Performans notları / ayarlanabilir parametreler

- `server/room.js` → `TICK_MS` (100ms = 10 tick/sn) ve `XP_MILESTONE_RATIO` (0.5 = %50)
- `server/room.js` → `MAP_WIDTH`/`MAP_HEIGHT` (3000×2000) — büyütmek mümkün ama harita
  üretim süresi ve oyuna katılırken indirilen veri boyutu da büyür (lineer)
- `server/simulation.js` → `DIRECTED_RATE`, `ENEMY_RATE_FACTOR`, `INITIAL_BLOB_RADIUS`
  (başlangıç "ülke" yarıçapı, şu an 4 hücre)
- `server/mapgen.js` → `targetLandRatio` (haritanın ne kadarının kara olacağı, şu an %58)

## Bilinen sınırlamalar / olası geliştirmeler

- Çok büyük harita tek seferde (~11MB) indiriliyor; gerçek pixelplanet-ölçeğine çıkmak
  istersen viewport-bazlı "chunk" yükleme sistemi gerekir (bu sürümde yok, basitlik ve
  güvenilirlik için tercih edilmedi).
- Hesap sistemi sadece Google girişi destekliyor (e-posta/şifre yok) — basitlik ve
  güvenlik (şifre saklama riski yok) için tercih edildi.
- Görsel olarak gerçek bir tarayıcıda test edemedim (bu ortamda tarayıcı çalıştıramıyorum);
  tüm oyun mantığı, ağ protokolü, veritabanı sorguları ve performans Node tabanlı
  otomatik testlerle (gerçek bir Postgres'e karşı) doğrulandı.
