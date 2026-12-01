/**
 * ESLint (flat config). Kurulum (bir kez): npm i -D eslint@9 @eslint/js@9 globals
 * Çalıştırma: npm run lint
 * Amaç biçim değil hata yakalamak: tanımsız değişken, erişilemeyen kod, yanlış karşılaştırma vb.
 */
const js = require('@eslint/js');
const globals = require('globals');

const relaxed = {
    'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
    'no-empty': ['warn', { allowEmptyCatch: true }],
    'no-useless-escape': 'off',
    'no-prototype-builtins': 'off'
};

module.exports = [
    { ignores: ['node_modules/**', 'public/uploads/**', 'logs/**', 'coverage/**', 'iisnode/**'] },
    {
        files: ['**/*.js'],
        ignores: ['assets/**', 'public/**'],
        ...js.configs.recommended,
        languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node } },
        rules: { ...js.configs.recommended.rules, ...relaxed, eqeqeq: ['error', 'smart'], 'no-var': 'warn' }
    },
    {
        files: ['test/**/*.js'],
        languageOptions: { globals: { ...globals.node, ...globals.browser } }
    },
    {
        // Tarayıcı betikleri: modül değil, sayfaya <script> ile yüklenir; ortak fonksiyonlar window üzerinden paylaşılır
        files: ['assets/**/*.js', 'public/**/*.js'],
        ...js.configs.recommended,
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'script',
            globals: {
                ...globals.browser, ...globals.serviceworker,
                escHtml: 'readonly', L: 'readonly', Chart: 'readonly', gsap: 'readonly', io: 'readonly',
                // Başka <script> dosyalarında tanımlı ortak fonksiyonlar (cart.js, api.js layout'ta yüklenir)
                sepetiYenile: 'readonly', tl: 'readonly', addToCart: 'readonly', formatTL: 'readonly',
                getActiveOrders: 'readonly', getPastOrders: 'readonly'
            }
        },
        rules: { ...js.configs.recommended.rules, ...relaxed, 'no-redeclare': ['warn', { builtinGlobals: false }], 'no-undef': 'error' }
    }
];
