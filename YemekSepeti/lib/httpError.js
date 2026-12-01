/** İstemciye gösterilebilir hata: servisler fırlatır, asyncRoute yanıta çevirir. */
class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

/**
 * Router sarmalayıcısı: HttpError → kendi durum kodu ve mesajı; diğer her hata → loglanır, 500 + genel mesaj.
 * Böylece iç hata ayrıntısı istemciye sızmaz ve her route'ta aynı try/catch tekrarlanmaz.
 */
function asyncRoute(handler, fallback = 'Sunucu hatası. Lütfen daha sonra tekrar deneyin.') {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (err) {
            if (res.headersSent) return next(err);
            if (err instanceof HttpError) return res.status(err.status).json({ success: false, message: err.message });
            console.error(`[${req.method} ${req.baseUrl}${req.path}]`, err);
            res.status(500).json({ success: false, message: fallback });
        }
    };
}

module.exports = { HttpError, asyncRoute };
