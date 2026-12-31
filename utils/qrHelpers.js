/**
 * Phase 3 QR Code helpers:
 * - Deterministic HMAC-SHA256 signing & verification of student hall ticket tokens
 * - QR image generation (Buffer for PDFKit & Data URL for web dashboard)
 */
const crypto = require('crypto');
const QRCode = require('qrcode');

const TOKEN_PREFIX = 'EHMS1';

function getSigningSecret() {
    return process.env.QR_SECRET || process.env.SESSION_SECRET || 'ehms-dev-qr-signing-key';
}

function computeSignature(studentId, rollNo) {
    const payload = `${TOKEN_PREFIX}:${studentId}:${String(rollNo || '').trim().toUpperCase()}`;
    return crypto
        .createHmac('sha256', getSigningSecret())
        .update(payload)
        .digest('hex')
        .slice(0, 16);
}

function createQrToken(studentId, rollNo) {
    const cleanRoll = String(rollNo || '').trim().toUpperCase();
    const sig = computeSignature(studentId, cleanRoll);
    return `${TOKEN_PREFIX}.${studentId}.${cleanRoll}.${sig}`;
}

function verifyQrToken(token) {
    const raw = String(token || '').trim();
    if (!raw.startsWith(`${TOKEN_PREFIX}.`)) {
        return { valid: false, isTokenFormat: false, error: 'Not a signed EHMS QR token.' };
    }
    const parts = raw.split('.');
    if (parts.length !== 4) {
        return { valid: false, isTokenFormat: true, error: 'Malformed QR token.' };
    }

    const [, idStr, rollNo, providedSig] = parts;
    const studentId = Number(idStr);
    if (!Number.isInteger(studentId) || studentId <= 0 || !rollNo || !providedSig) {
        return { valid: false, isTokenFormat: true, error: 'Invalid QR token payload.' };
    }

    const expectedSig = computeSignature(studentId, rollNo);
    const bufA = Buffer.from(providedSig, 'utf8');
    const bufB = Buffer.from(expectedSig, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
        return { valid: false, isTokenFormat: true, error: 'Invalid or tampered QR signature.' };
    }

    return { valid: true, isTokenFormat: true, studentId, rollNo: rollNo.toUpperCase() };
}

async function generateQrBuffer(text) {
    return QRCode.toBuffer(text, {
        type: 'png',
        width: 180,
        margin: 1,
        errorCorrectionLevel: 'M'
    });
}

async function generateQrDataUrl(text) {
    return QRCode.toDataURL(text, {
        width: 200,
        margin: 1,
        errorCorrectionLevel: 'M'
    });
}

module.exports = {
    TOKEN_PREFIX,
    createQrToken,
    verifyQrToken,
    generateQrBuffer,
    generateQrDataUrl
};
