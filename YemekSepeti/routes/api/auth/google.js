/**
 * Kimlik doğrulama — Google ile giriş/kayıt
 */
const express = require("express");
const crypto = require("crypto");
const { User } = require("../../../models");
const { body } = require('express-validator');
const { getDomainType } = require('../../../middleware/auth');
const { isGoogleOAuthConfigured } = require('../../../config/google-oauth');
const { regenerateSession } = require('../../../lib/sessionHelper');
const externalUrls = require('../../../lib/externalUrls');
const { hashPassword, getBaseUrl, buildSessionUserData } = require("../../../lib/authHelpers");
const router = express.Router();

function getGoogleOAuthConfig(req) {
    const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
    const fallbackRedirect = `${getBaseUrl(req)}/api/auth/google/callback`;
    /** Boş bırakılırsa her host (localhost, partner.localhost) için doğru callback kullanılır; Google Console'da her URI yetkilendirilmeli. */
    const redirectUri = ((process.env.GOOGLE_REDIRECT_URI || '').trim() || fallbackRedirect);

    return {
        clientId,
        clientSecret,
        redirectUri,
        configured: isGoogleOAuthConfigured()
    };
}

function parseGoogleOAuthState(state) {
    try {
        const decoded = Buffer.from(String(state), 'base64').toString('utf8');
        const parsed = JSON.parse(decoded);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
    } catch {
        return null;
    }
}

function clearGoogleOAuthSession(req) {
    if (req.session) {
        delete req.session.googleOAuth;
    }
}

function getPostLoginRedirect(userData) {
    if (!userData) return '/';
    if (userData.role === 'admin' || userData.role === 'super_admin' || userData.role === 'support') return '/admin/users';
    if (userData.role === 'seller') {
        if (!userData.sellerId) return '/register/documents';
        if (!userData.sellerApproved) return '/seller/pending-approval';
        if (userData.sellerId) return `/seller/${userData.sellerId}/dashboard`;
        return '/seller/dashboard';
    }
    if (userData.role === 'courier') {
        if (!userData.courierId) return '/register/documents';
        if (!userData.courierApproved) return '/courier/pending-approval';
        return `/courier/${userData.courierId}/dashboard`;
    }
    return '/';
}

function startGoogleOAuth(req, res, intent) {
    const safeIntent = intent === 'register' ? 'register' : 'login';
    const oauthConfig = getGoogleOAuthConfig(req);

    if (!oauthConfig.configured) {
        const page = safeIntent === 'register' ? '/register' : '/login';
        return res.redirect(`${page}?googleError=not_configured`);
    }

    const dt = getDomainType(req);
    if (dt === 'admin') {
        return res.redirect('/login?googleError=not_configured');
    }
    /** partner.* → satıcı/kurye; diğer → alıcı (buyer) akışı */
    const portal = dt === 'partner' ? 'partner' : 'buyer';

    const csrfToken = crypto.randomBytes(24).toString('hex');
    const statePayload = Buffer.from(JSON.stringify({ csrf: csrfToken, intent: safeIntent, portal }), 'utf8').toString('base64');

    req.session.googleOAuth = {
        state: csrfToken,
        intent: safeIntent,
        portal,
        createdAt: Date.now()
    };

    const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    googleAuthUrl.searchParams.set('client_id', oauthConfig.clientId);
    googleAuthUrl.searchParams.set('redirect_uri', oauthConfig.redirectUri);
    googleAuthUrl.searchParams.set('response_type', 'code');
    googleAuthUrl.searchParams.set('scope', 'openid email profile');
    googleAuthUrl.searchParams.set('state', statePayload);
    googleAuthUrl.searchParams.set('prompt', 'select_account');
    googleAuthUrl.searchParams.set('access_type', 'offline');

    return res.redirect(googleAuthUrl.toString());
}

router.get('/google/login', (req, res) => startGoogleOAuth(req, res, 'login'));

router.get('/google/register', (req, res) => startGoogleOAuth(req, res, 'register'));

router.get('/google/callback', async (req, res) => {
    const fallbackIntent = req.session?.googleOAuth?.intent === 'register' ? 'register' : 'login';
    const fallbackPage = fallbackIntent === 'register' ? '/register' : '/login';
    const fallbackWithError = (errorCode) => `${fallbackPage}?googleError=${encodeURIComponent(errorCode)}`;

    try {
        const { code, state, error } = req.query;
        if (error) {
            clearGoogleOAuthSession(req);
            return res.redirect(fallbackWithError('access_denied'));
        }

        if (!code || !state || !req.session?.googleOAuth) {
            clearGoogleOAuthSession(req);
            return res.redirect(fallbackWithError('invalid_state'));
        }

        const parsedState = parseGoogleOAuthState(state);
        const sessionState = req.session.googleOAuth;
        const isStateValid = parsedState && parsedState.csrf && parsedState.csrf === sessionState.state;

        if (!isStateValid) {
            clearGoogleOAuthSession(req);
            return res.redirect(fallbackWithError('invalid_state'));
        }

        // state tek kullanımlık. intent/portal istemcinin düzenleyebildiği state'ten değil, OTURUMDAN okunur;
        // aksi halde portal "partner" yapılarak alıcı domaininde satıcı oturumu açılabiliyordu.
        clearGoogleOAuthSession(req);
        const intent = sessionState.intent === 'register' ? 'register' : 'login';
        const portal = sessionState.portal === 'partner' ? 'partner' : 'buyer';
        const oauthConfig = getGoogleOAuthConfig(req);
        const redirectWithIntentError = (errorCode) => `/${intent}?googleError=${encodeURIComponent(errorCode)}`;

        if (!oauthConfig.configured) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('not_configured'));
        }
        const domainTypeCb = getDomainType(req);
        if (domainTypeCb === 'admin') {
            clearGoogleOAuthSession(req);
            return res.redirect('/login?googleError=not_configured');
        }

        const tokenResponse = await fetch(externalUrls.googleToken, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
                code: String(code),
                client_id: oauthConfig.clientId,
                client_secret: oauthConfig.clientSecret,
                redirect_uri: oauthConfig.redirectUri,
                grant_type: 'authorization_code'
            })
        });

        if (!tokenResponse.ok) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('token_exchange_failed'));
        }

        const tokenData = await tokenResponse.json();
        if (!tokenData.access_token) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('token_missing'));
        }

        const profileResponse = await fetch(externalUrls.googleUserinfo, {
            headers: {
                Authorization: `Bearer ${tokenData.access_token}`
            }
        });

        if (!profileResponse.ok) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('profile_fetch_failed'));
        }

        const profileData = await profileResponse.json();
        const email = String(profileData.email || '').trim().toLowerCase();
        if (!email) {
            clearGoogleOAuthSession(req);
            return res.redirect(redirectWithIntentError('email_missing'));
        }

        // Doğrulanmamış Google e-postası başkasına ait olabilir: hesaba bağlanamaz, hesap açamaz
        if (profileData.email_verified !== true && profileData.email_verified !== 'true') {
            return res.redirect(redirectWithIntentError('email_not_verified'));
        }

        let user = await User.findOne({ where: { email } });

        if (intent === 'login') {
            if (!user) {
                clearGoogleOAuthSession(req);
                return res.redirect('/register?googleError=account_not_found');
            }
            if (portal === 'partner') {
                if (user.role !== 'seller' && user.role !== 'courier') {
                    clearGoogleOAuthSession(req);
                    return res.redirect('/login?googleError=wrong_role_partner');
                }
            } else if (user.role !== 'buyer') {
                clearGoogleOAuthSession(req);
                return res.redirect('/login?googleError=wrong_role_buyer');
            }
        } else {
            if (!user) {
                if (portal === 'partner') {
                    clearGoogleOAuthSession(req);
                    return res.redirect('/register?googleError=partner_use_email');
                }
                const generatedPassword = crypto.randomBytes(32).toString('hex');
                const fallbackName = email.split('@')[0] || 'Google Kullanıcısı';
                const fullname = String(profileData.name || fallbackName).trim().slice(0, 255) || 'Google Kullanıcısı';

                user = await User.create({
                    email,
                    password: await hashPassword(generatedPassword),
                    fullname,
                    role: 'buyer',
                    email_verified: true
                });
            } else {
                if (portal === 'partner') {
                    if (user.role !== 'seller' && user.role !== 'courier') {
                        clearGoogleOAuthSession(req);
                        return res.redirect('/login?googleError=account_not_found');
                    }
                } else if (user.role !== 'buyer') {
                    clearGoogleOAuthSession(req);
                    return res.redirect('/login?googleError=account_not_found');
                }
            }
        }

        if (user.email_verified !== true) {
            await user.update({ email_verified: true });
        }

        if (user.is_active === false) {
            clearGoogleOAuthSession(req);
            return res.redirect('/login?googleError=inactive_account');
        }

        const userData = await buildSessionUserData(user);
        // Session fixation önlemi (googleOAuth state'i de bununla temizlenir)
        await regenerateSession(req);
        req.session.user = userData;
        req.session.isAuthenticated = true;
        req.session.loginAt = Date.now();
        req.session.csrfToken = crypto.randomBytes(32).toString('hex');

        // Partner portal (satıcı/kurye) → partner subdomain'ine yönlendir
        const redirectPath = getPostLoginRedirect(userData);
        if (portal === 'partner' && (userData.role === 'seller' || userData.role === 'courier')) {
            const partnerDomain = process.env.PARTNER_DOMAIN || 'partner.evlezzetleri.site';
            const proto = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
            return res.redirect(`${proto}://${partnerDomain}${redirectPath}`);
        }
        return res.redirect(redirectPath);
    } catch (error) {
        clearGoogleOAuthSession(req);
        return res.redirect(fallbackWithError('oauth_failed'));
    }
});

module.exports = router;
