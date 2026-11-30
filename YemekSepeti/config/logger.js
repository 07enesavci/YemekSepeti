/**
 * Log rotasyonu: Günlük dosyalar, en fazla 14 gün saklanır.
 * SQL injection önlemi: Uygulama kodu Sequelize ORM kullanıyor; ham SQL yazılacaksa
 * mutlaka sequelize.query(sql, { replacements: {...} }) ile parametre binding kullanılmalı.
 */
const path = require('path');
const fs = require('fs');
const winston = require('winston');
const DailyRotateFile = require('winston-daily-rotate-file');

const logsDir = path.resolve(__dirname, '..', 'logs');
if (!fs.existsSync(logsDir)) {
    try { fs.mkdirSync(logsDir, { recursive: true }); } catch (err) {}
}

const transport = new DailyRotateFile({
    dirname: logsDir,
    filename: 'app-%DATE%.log',
    datePattern: 'YYYY-MM-DD',
    maxSize: '20m',
    maxFiles: '14d',
    format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DDTHH:mm:ss.SSSZ' }),
        winston.format.printf(({ level, message, timestamp, ...meta }) => {
            const metaStr = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
            return `[${timestamp}] [${level.toUpperCase()}] ${message}${metaStr}`;
        })
    )
});

// LOG_LEVEL: error | warn | info | debug  (varsayılan info; ayrıntılı socket/sipariş izleri için debug)
const LOG_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();

const logger = winston.createLogger({
    level: LOG_LEVEL,
    format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DDTHH:mm:ss.SSSZ' }),
        winston.format.printf(({ level, message, timestamp, ...meta }) => {
            const metaStr = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
            return `[${timestamp}] [${level.toUpperCase()}] ${message}${metaStr}`;
        })
    ),
    transports: [transport]
});

function writeLog(level, message, data = null) {
    const meta = data && typeof data === 'object' ? data : (data ? { data } : {});
    logger.log(level.toLowerCase(), message, meta);
    if (level === 'ERROR') {
        console.error(`[${new Date().toISOString()}] ${message}`, data || '');
    } else if (level === 'WARN') {
        console.warn(`[${new Date().toISOString()}] ${message}`, data || '');
    } else if (level === 'DEBUG' && LOG_LEVEL === 'debug') {
        console.log(`[${new Date().toISOString()}] ${message}`, data || '');
    }
}

/** Ayrıntılı izleme logu — yalnızca LOG_LEVEL=debug iken yazılır/gösterilir. */
function debugLog(message, data = null) {
    if (LOG_LEVEL !== 'debug') return;
    writeLog('DEBUG', message, data);
}

module.exports = { writeLog, debugLog, logger };
