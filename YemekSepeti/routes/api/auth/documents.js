/**
 * Kimlik doğrulama — satıcı/kurye belgeleri
 */
const express = require("express");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const { User, Seller, Courier, Address } = require("../../../models");
const { writeLog } = require('../../../config/logger');
const { uploadLimiter } = require('../../../middleware/security');
const { submitDocumentsJsonValidation, handleValidationErrors: handleValidate } = require('../../../middleware/validate');
const { removeMerchantDocument } = require('../../../lib/uploadFiles');
const { kitchenName } = require('../../../lib/turkishSuffix');
const router = express.Router();

// --- MAGIC BYTES KONTROLÜ (Belge yüklemeleri için) ---
// İzin verilen belge türlerinin magic bytes imzaları (PDF, JPG, PNG)
const DOCUMENT_SIGNATURES = [
    { ext: '.pdf', magic: [0x25, 0x50, 0x44, 0x46] },          // %PDF
    { ext: '.jpg', magic: [0xFF, 0xD8, 0xFF] },                  // JPEG
    { ext: '.png', magic: [0x89, 0x50, 0x4E, 0x47] }            // PNG
];

/** Buffer'ın ilk byte'larına bakarak belge türünü tespit eder; uzantıyı döndürür (bilinmiyorsa null). */
function detectDocumentExt(buf) {
    if (!buf || buf.length < 4) return null;
    for (const sig of DOCUMENT_SIGNATURES) {
        let match = true;
        for (let i = 0; i < sig.magic.length; i++) {
            if (buf[i] !== sig.magic[i]) { match = false; break; }
        }
        if (match) return sig.ext;
    }
    return null;
}

function detectDocumentExtFromFile(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(8);
        fs.readSync(fd, buf, 0, 8, 0);
        fs.closeSync(fd);
        return detectDocumentExt(buf);
    } catch (_) {
        return null;
    }
}

function removeUploadedFiles(files) {
    if (!files) return;
    for (const fieldFiles of Object.values(files)) {
        for (const f of fieldFiles || []) {
            try { fs.unlinkSync(f.path); } catch (_) {}
        }
    }
}

/**
 * Yüklenen belgeleri magic bytes ile doğrular ve dosya uzantısını İÇERİKTEN üretir.
 * GÜVENLİK: Uzantı kullanıcının verdiği dosya adından ALINMAZ. Eskiden "%PDF<script>..." içerikli
 * "kimlik.html" dosyası magic kontrolünü geçip .html olarak kaydediliyor, admin "Tam Boyut Aç"
 * dediğinde admin domaininde script çalışıyordu (stored XSS).
 * Hata varsa tüm dosyaları siler ve hata mesajı döndürür.
 */
function verifyDocumentFiles(files) {
    if (!files) return null;
    for (const fieldFiles of Object.values(files)) {
        for (const f of fieldFiles) {
            const ext = detectDocumentExtFromFile(f.path);
            if (!ext) {
                removeUploadedFiles(files);
                return `Yüklenen dosya geçerli bir belge değil (${f.fieldname}). Yalnızca PDF, JPG ve PNG kabul edilir.`;
            }
            const finalPath = f.path + ext;
            fs.renameSync(f.path, finalPath);
            f.path = finalPath;
            f.filename = path.basename(finalPath);
        }
    }
    return null;
}

function newDocumentBaseName(fieldName) {
    return `${fieldName}-${Date.now()}-${crypto.randomBytes(12).toString('hex')}`;
}

// BELGE YÜKLE (Satıcı/Kurye — 3. adım, giriş yapmış kullanıcı)
// Prod ortamda çalışma dizini farklı olabildiği için absolute path kullan.
const docsUploadDir = path.resolve(__dirname, '..', '..', '..', 'public', 'uploads', 'merchants');

if (!fs.existsSync(docsUploadDir)) fs.mkdirSync(docsUploadDir, { recursive: true });

const documentStorage = multer.diskStorage({
    destination: function (req, file, cb) { cb(null, docsUploadDir); },
    // Uzantısız geçici ad; gerçek uzantı içerik doğrulandıktan sonra verifyDocumentFiles'ta eklenir.
    filename: function (req, file, cb) {
        cb(null, newDocumentBaseName(file.fieldname));
    }
});

const documentsUpload = multer({
    storage: documentStorage,
    limits: {
        // 5MB/dosya: IIS/Cloudflare timeout ve 520 riskini azaltır
        fileSize: 5 * 1024 * 1024,
        files: 5,
        fields: 20
    },
    fileFilter: function (req, file, cb) {
        const okMime = /^(application\/pdf|image\/(jpeg|jpg|png))$/i.test(file.mimetype || '');
        if (!okMime) return cb(new Error('Yalnızca PDF, JPG ve PNG belgeleri yüklenebilir.'));
        cb(null, true);
    }
}).fields([
    { name: 'taxPlate', maxCount: 1 },
    { name: 'idCard', maxCount: 1 },
    { name: 'activityCert', maxCount: 1 },
    { name: 'businessLicense', maxCount: 1 },
    { name: 'driverLicense', maxCount: 1 }
]);

// Belge yüklemeden ÖNCE oturum/rol/tekrar kontrolü: giriş yapmamış biri diske dosya yazamaz
// (eskiden multer auth'tan önce çalıştığı için anonim istekler diski doldurabiliyordu).
async function requireDocumentUploader(req, res, next) {
    try {
        if (!req.session || !req.session.user || !req.session.isAuthenticated) {
            return res.status(401).json({ success: false, message: "Oturum bulunamadı. Lütfen giriş yapın." });
        }
        const { role, id: userId } = req.session.user;
        if (role !== 'seller' && role !== 'courier') {
            return res.status(403).json({ success: false, message: "Bu işlem sadece satıcı veya kurye için geçerlidir." });
        }
        const existing = role === 'seller'
            ? await Seller.findOne({ where: { user_id: userId }, attributes: ['id'] })
            : await Courier.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
        next();
    } catch (err) {
        return res.status(500).json({ success: false, message: "Belgeler yüklenemedi." });
    }
}

router.post("/submit-documents", uploadLimiter, requireDocumentUploader, (req, res, next) => {
    documentsUpload(req, res, (err) => {
        if (!err) {
            return next();
        }
        removeUploadedFiles(req.files);
        console.error("[submit-documents] Multer hatası:", err.code || err.message);
        const msg =
            err.code === 'LIMIT_FILE_SIZE'
                ? 'Dosya boyutu çok büyük. Lütfen daha küçük dosya yükleyin.'
                : (err.message || 'Dosya yükleme hatası.');
        return res.status(400).json({ success: false, message: msg });
    });
}, async (req, res) => {
    // Başarısız her yanıtta yüklenen dosyaları diskte bırakma
    const origStatus = res.status.bind(res);
    res.status = (code) => {
        if (code >= 400) removeUploadedFiles(req.files);
        return origStatus(code);
    };
    try {
        const { role } = req.session.user;
        const userId = req.session.user.id;
        const files = req.files || {};

        // Magic bytes doğrulaması: yüklenen belgeler gerçek PDF/JPG/PNG mı?
        const magicErr = verifyDocumentFiles(files);
        if (magicErr) {
            return res.status(400).json({ success: false, message: magicErr });
        }
        const getPath = (name) => (files[name] && files[name][0] && files[name][0].path) ? `/uploads/merchants/${path.basename(files[name][0].path)}` : null;

        if (role === 'seller') {
            const existing = await Seller.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const user = await User.findByPk(userId);
            if (!user) return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });
            const taxPlate = getPath('taxPlate');
            const idCard = getPath('idCard');
            const activityCert = getPath('activityCert');
            const businessLicense = getPath('businessLicense');
            if (!taxPlate || !idCard || !activityCert || !businessLicense) {
                return res.status(400).json({ success: false, message: "Satıcı için 4 belge zorunludur." });
            }

            // Adres bilgisi (multipart endpoint için body'den alıyoruz)
            const addrCity = (req.body && req.body.city) || '';
            const addrDistrict = (req.body && req.body.district) || '';
            const addrNeighborhood = (req.body && req.body.neighborhood) || '';
            const addrFull = (req.body && req.body.full_address) || '';
            const locationText = (addrDistrict && addrCity) ? `${addrDistrict}, ${addrCity}` : 'Belirtilmedi';

            const seller = await Seller.create({
                user_id: userId,
                shop_name: kitchenName(user.fullname),
                location: locationText,
                is_active: false,
                is_open: true,
                tax_plate: taxPlate,
                id_card: idCard,
                activity_cert: activityCert,
                business_license: businessLicense
            });

            if (addrCity && addrFull) {
                try {
                    const fullAddressText = [addrNeighborhood, addrFull].filter(Boolean).join(', ');
                    await Address.create({
                        user_id: userId,
                        title: 'İşyeri Adresi',
                        full_address: fullAddressText,
                        district: addrDistrict || null,
                        city: addrCity,
                        is_default: true
                    });
                } catch (addrErr) {
                    console.error("[submit-documents] Adres kaydı:", addrErr.message);
                }
            }

            req.session.user.sellerId = seller.id;
            req.session.user.sellerApproved = false;
            writeLog('INFO', 'Satıcı belgeleri kaydedildi', { userId: req.session.user.id });
            return res.status(201).json({ success: true, redirectUrl: '/seller/pending-approval' });
        }

        if (role === 'courier') {
            const existing = await Courier.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const idCard = getPath('idCard');
            const driverLicense = getPath('driverLicense');
            if (!idCard || !driverLicense) {
                return res.status(400).json({ success: false, message: "Kurye için Kimlik ve Ehliyet belgeleri zorunludur." });
            }
            const courier = await Courier.create({
                user_id: userId,
                id_card: idCard,
                driver_license: driverLicense,
                is_active: false
            });
            req.session.user.courierId = courier.id;
            req.session.user.courierApproved = false;
            writeLog('INFO', 'Kurye belgeleri kaydedildi', { userId: req.session.user.id });
            return res.status(201).json({ success: true, redirectUrl: '/courier/pending-approval' });
        }

        return res.status(403).json({ success: false, message: "Bu işlem sadece satıcı veya kurye için geçerlidir." });
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
        console.error("[submit-documents] Hata:", error.message, error.stack);
        res.status(500).json({ success: false, message: "Belgeler yüklenemedi." });
    }
});

// Yöntem 2: JSON ile base64 belge yükleme (multipart 520 alıyorsa kullanılır)
function saveBase64ToFile(fieldName, dataUrlOrBase64, destDir) {
    if (!dataUrlOrBase64 || typeof dataUrlOrBase64 !== 'string') return null;
    const base64 = dataUrlOrBase64.replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(base64, 'base64');
    if (buf.length > 5 * 1024 * 1024) return null;
    // Uzantı istemcinin beyan ettiği MIME'dan değil, içeriğin kendisinden belirlenir
    const ext = detectDocumentExt(buf);
    if (!ext) return null;
    const filename = newDocumentBaseName(fieldName) + ext;
    const fullPath = path.join(destDir, filename);
    fs.writeFileSync(fullPath, buf);
    return '/uploads/merchants/' + filename;
}

// Gövde burada, oturum/rol kontrolünden SONRA ayrıştırılır (server.js genel 2MB parser'ı bu ucu atlar).
// 4 belge x 5MB base64 (~%33 şişme) ≈ 27MB; IIS sınırı 30MB (web.config maxAllowedContentLength).
const documentsJsonParser = express.json({ limit: '28mb' });
// server.js'teki null byte / CRLF temizliği gövde boşken çalıştı; ayrıştırılan gövdeye burada uygulanır
function sanitizeParsedBody(req, _res, next) {
    const clean = (obj) => {
        if (!obj || typeof obj !== 'object') return;
        for (const k of Object.keys(obj)) {
            if (typeof obj[k] === 'string') obj[k] = obj[k].replace(/[\x00\r\n]/g, ''); // eslint-disable-line no-control-regex -- null byte bilerek siliniyor
            else if (obj[k] && typeof obj[k] === 'object') clean(obj[k]);
        }
    };
    if (req.body === undefined) req.body = {};
    clean(req.body);
    next();
}

router.post("/submit-documents-json", uploadLimiter, requireDocumentUploader, documentsJsonParser, sanitizeParsedBody, submitDocumentsJsonValidation, handleValidate, async (req, res) => {
    const addr = (req.body && req.body.address) || {};
    if (typeof addr !== 'object' || ['city', 'district', 'neighborhood', 'full_address'].some((k) => addr[k] != null && typeof addr[k] !== 'string')) {
        return res.status(400).json({ success: false, message: "Geçersiz adres bilgisi." });
    }
    // Başarısız her yanıtta yazılan belgeleri diskte bırakma
    const written = [];
    const origStatus = res.status.bind(res);
    res.status = (code) => {
        if (code >= 400) written.splice(0).forEach(removeMerchantDocument);
        return origStatus(code);
    };
    try {
        const role = req.session.user.role;
        const userId = req.session.user.id;
        const docs = (req.body && req.body.documents) || {};
        const saved = {};
        const fieldNames = role === 'seller'
            ? ['taxPlate', 'idCard', 'activityCert', 'businessLicense']
            : ['idCard', 'driverLicense'];
        for (const name of fieldNames) {
            const webPath = saveBase64ToFile(name, docs[name], docsUploadDir);
            if (webPath) { saved[name] = webPath; written.push(webPath); }
        }
        const missing = fieldNames.filter(function(n) { return !saved[n]; });
        if (missing.length > 0) {
            return res.status(400).json({ success: false, message: "Eksik veya geçersiz belge (yalnızca PDF/JPG/PNG): " + missing.join(', ') });
        }
        if (role === 'seller') {
            const existing = await Seller.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const user = await User.findByPk(userId);
            if (!user) return res.status(404).json({ success: false, message: "Kullanıcı bulunamadı." });

            // Adres bilgisi
            const addrCity = (addr.city || '').trim();
            const addrDistrict = (addr.district || '').trim();
            const addrNeighborhood = (addr.neighborhood || '').trim();
            const addrFull = (addr.full_address || '').trim();
            const locationText = (addrDistrict && addrCity) ? `${addrDistrict}, ${addrCity}` : 'Belirtilmedi';

            const seller = await Seller.create({
                user_id: userId,
                shop_name: kitchenName(user.fullname),
                location: locationText,
                is_active: false,
                is_open: true,
                tax_plate: saved.taxPlate,
                id_card: saved.idCard,
                activity_cert: saved.activityCert,
                business_license: saved.businessLicense
            });

            // Adres kaydı oluştur (başarısız olsa bile satıcı kaydı tamam sayılır)
            if (addrCity && addrFull) {
                try {
                    const fullAddressText = [addrNeighborhood, addrFull].filter(Boolean).join(', ');
                    await Address.create({
                        user_id: userId,
                        title: 'İşyeri Adresi',
                        full_address: fullAddressText,
                        district: addrDistrict || null,
                        city: addrCity,
                        is_default: true
                    });
                } catch (addrErr) {
                    console.error("[submit-documents-json] Adres kaydı:", addrErr.message);
                }
            }

            req.session.user.sellerId = seller.id;
            req.session.user.sellerApproved = false;
            return res.status(201).json({ success: true, redirectUrl: '/seller/pending-approval' });
        }
        if (role === 'courier') {
            const existing = await Courier.findOne({ where: { user_id: userId } });
            if (existing) return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
            const courier = await Courier.create({
                user_id: userId,
                id_card: saved.idCard,
                driver_license: saved.driverLicense,
                is_active: false
            });
            req.session.user.courierId = courier.id;
            req.session.user.courierApproved = false;
            return res.status(201).json({ success: true, redirectUrl: '/courier/pending-approval' });
        }
        return res.status(403).json({ success: false, message: "Bu işlem sadece satıcı veya kurye için geçerlidir." });
    } catch (error) {
        if (error.name === 'SequelizeUniqueConstraintError') return res.status(400).json({ success: false, message: "Belgeler zaten gönderildi." });
        console.error("[submit-documents-json] Hata:", error.message, error.stack);
        res.status(500).json({ success: false, message: "Belgeler yüklenemedi." });
    }
});

module.exports = router;
