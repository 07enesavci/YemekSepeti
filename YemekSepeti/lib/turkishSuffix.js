/**
 * Türkçe tamlama (ilgi) eki: "Ahmet" → "Ahmet'in", "Ayşe" → "Ayşe'nin", "Avcı" → "Avcı'nın".
 * Ünlü uyumu son ünlüye göre seçilir; isim ünlüyle bitiyorsa kaynaştırma "n" eklenir.
 * Büyük/küçük harf Türkçe kurallarına göre çözülür (I → ı, İ → i).
 */
const VOWELS = 'aeıioöuü';
const HARMONY = { a: 'ı', ı: 'ı', e: 'i', i: 'i', o: 'u', u: 'u', ö: 'ü', ü: 'ü' };

function genitiveSuffix(name) {
    const lower = String(name || '').trim().toLocaleLowerCase('tr-TR').replace(/[^a-zçğıöşü]/g, '');
    if (!lower) return "'in";
    let lastVowel = null;
    for (let i = lower.length - 1; i >= 0; i--) {
        if (VOWELS.includes(lower[i])) { lastVowel = lower[i]; break; }
    }
    const v = HARMONY[lastVowel] || 'i';
    const endsWithVowel = VOWELS.includes(lower[lower.length - 1]);
    return endsWithVowel ? `'n${v}n` : `'${v}n`;
}

/** "Enes Avcı" → "Enes Avcı'nın Mutfağı" */
function kitchenName(fullname) {
    const base = String(fullname || '').trim();
    return `${base}${genitiveSuffix(base)} Mutfağı`;
}

module.exports = { genitiveSuffix, kitchenName };
