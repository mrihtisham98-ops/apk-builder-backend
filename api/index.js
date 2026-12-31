const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const zlib = require('zlib');
// AdMob is integrated by the build workflow, not by rewriting user HTML here.
function normalizeAdMob(input) {
    const c = input && typeof input === 'object' ? input : {};
    const out = { enabled: c.enabled === true, testMode: c.testMode !== false };
    const test = {
        appId: 'ca-app-pub-3940256099942544~3347511713',
        bannerId: '',
        interstitialId: 'ca-app-pub-3940256099942544/1033173712',
        rewardedId: 'ca-app-pub-3940256099942544/5224354917',
        nativeId: 'ca-app-pub-3940256099942544/2247696110',
        appOpenId: 'ca-app-pub-3940256099942544/9257395921'
    };
    for (const key of Object.keys(test)) out[key] = out.testMode ? test[key] : String(c[key] || '').trim();
    if (out.enabled) {
        if (!/^ca-app-pub-\d{16}~\d{10}$/.test(out.appId)) throw new Error('Invalid AdMob App ID.');
        for (const key of ['bannerId','interstitialId','rewardedId','nativeId','appOpenId']) {
            if (out[key] && !/^ca-app-pub-\d{16}\/\d{10}$/.test(out[key])) throw new Error('Invalid AdMob ' + key + '.');
        }
    }
    return out;
}
// [NEW] R2 Integration ke liye AWS SDK imports
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();

// ============================================================
// CORS CONFIGURATION
// - Vercel par deployment protection ke saath preflight 401
//   ho sakta hai; isliye explicit OPTIONS handling add ki.
// - Origin ko env var se configure karo taake production
//   domain hardcode na ho.
// ============================================================
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
    : '*';

app.use(cors({
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: false
}));

// Explicit OPTIONS preflight handler (Vercel par zaroori)
app.options('*', (req, res) => {
    res.status(204).end();
});

// [CHANGE 1] JSON body limit 50mb -> 100mb
// NOTE: Vercel par ye kaam NAHI karega jab tak
// VERCEL_SUPPORT_LARGE_REQUEST_BODY=1 set na ho.
// 4.5 MB default limit Vercel khud enforce karta hai.
app.use(express.json({ limit: '100mb', verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPO = 'mrihtisham98-ops/apk-builder-backend';
const API = `https://api.github.com/repos/${GITHUB_REPO}`;

const github = axios.create({
    headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
    },
    // [CHANGE 2] 30s -> 60s (bade projects ke liye)
    timeout: 60000
});

// ============================================================
// PROJECT FILE HELPERS
// ============================================================

function flattenFiles(obj, prefix = '', output = []) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('Invalid project files.');
    }

    for (const [name, value] of Object.entries(obj)) {
        if (
            !name ||
            name.includes('/') ||
            name.includes('\\') ||
            name === '.' ||
            name === '..'
        ) {
            throw new Error('Invalid file name: ' + name);
        }

        const relative = prefix ? `${prefix}/${name}` : name;

        if (value && typeof value === 'object' && !Array.isArray(value)) {
            flattenFiles(value, relative, output);
        } else if (typeof value === 'string') {
            output.push({ path: relative, content: value });
        } else {
            throw new Error('Invalid file content: ' + relative);
        }
    }

    return output;
}

async function createBlob(content, encoding = 'utf-8') {
    const response = await github.post(`${API}/git/blobs`, {
        content,
        encoding
    });

    return response.data.sha;
}

// ============================================================
// [CHANGE 3] BINARY FILE DETECTION
// Images/fonts ko UTF-8 se encode karne par bytes corrupt
// ho jate hain. Ye helpers base64 payload ko lossless
// transfer karte hain.
// ============================================================

function isBinaryContent(content) {
    if (typeof content !== 'string' || !content) return false;

    if (/^data:(image|font|application)\/[a-zA-Z0-9.+-]+;base64,/i.test(content)) {
        return true;
    }

    if (
        content.length > 40 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(content) &&
        content.length % 4 === 0
    ) {
        return true;
    }

    if (content.includes('\u0000')) {
        return true;
    }

    return false;
}

function extractBase64Content(content) {
    const dataUri = content.match(
        /^data:(image|font|application)\/[a-zA-Z0-9.+-]+;base64,(.+)$/i
    );
    if (dataUri) return dataUri[2];
    return content;
}

// ============================================================
// [NEW] R2 SECURE UPLOAD URL GENERATOR
// Ye endpoint frontend ko ek secure temporary link dega
// ============================================================

const r2Client = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    // Cloudflare R2 S3 API works reliably with path-style bucket addressing.
    forcePathStyle: true,
    // Avoid SDK-injected checksum requirements on browser-side presigned PUT uploads.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
});

// Monthly plan gate: only the server can reserve or finish build credits.
const PLAN_WORKER_URL = (process.env.PLAN_WORKER_URL || '').replace(/\/+$/, '');
const BUILD_API_SECRET = process.env.BUILD_API_SECRET;
async function reservePlanBuild(req, id, kind) {
    if (!PLAN_WORKER_URL || !BUILD_API_SECRET) throw Object.assign(new Error('Plan backend is not configured.'), {status: 503});
    const auth = req.get('Authorization') || '';
    if (!/^Bearer \S+$/.test(auth)) throw Object.assign(new Error('Login required.'), {status: 401});
    const r = await axios.post(`${PLAN_WORKER_URL}/build/reserve`, {id, kind}, {
        headers: {Authorization: auth, 'X-Build-Secret': BUILD_API_SECRET}, timeout: 15000, validateStatus: () => true
    });
    if (r.status !== 200 || !r.data?.success) throw Object.assign(new Error(r.data?.message || 'Build limit check failed.'), {status: r.status >= 400 && r.status < 500 ? r.status : 503});
}
async function finishPlanBuild(id, status) {
    if (!PLAN_WORKER_URL || !BUILD_API_SECRET) return;
    try { await axios.post(`${PLAN_WORKER_URL}/build/finish`, {id, status}, {headers: {'X-Build-Secret': BUILD_API_SECRET}, timeout: 15000}); }
    catch (e) { console.error('Plan finish failed:', id, e.message); }
}

// Safepay hosted checkout: secrets stay on Vercel, never in editor HTML.
const SAFEPAY_HOST = process.env.SAFEPAY_ENV === 'production' ? 'https://api.getsafepay.com' : 'https://sandbox.api.getsafepay.com';
const SAFEPAY_CHECKOUT_HOST = process.env.SAFEPAY_ENV === 'production' ? 'https://getsafepay.com' : 'https://sandbox.api.getsafepay.com';
function sfpySecretHeaders() { return {'Content-Type':'application/json','X-SFPY-MERCHANT-SECRET':process.env.SAFEPAY_SECRET_KEY}; }
async function workerCall(path, body) {
    if (!PLAN_WORKER_URL || !BUILD_API_SECRET) throw Object.assign(new Error('Plan worker payment integration is not configured.'),{status:503});
    const r=await axios.post(PLAN_WORKER_URL+path,body,{headers:{'X-Build-Secret':BUILD_API_SECRET,'Content-Type':'application/json'},timeout:15000,validateStatus:()=>true});
    if(r.status<200||r.status>=300||!r.data?.success) throw Object.assign(new Error(r.data?.message||'Plan worker request failed.'),{status:r.status||502});
    return r.data;
}
async function safepayFetchPayment(tracker) {
    const r=await axios.get(`${SAFEPAY_HOST}/reporter/api/v1/payments/${encodeURIComponent(tracker)}`,{headers:sfpySecretHeaders(),timeout:15000});
    return r.data;
}
async function activateVerifiedTracker(tracker) {
    const response=await safepayFetchPayment(tracker);
    // Safepay Reporter normally returns {data:{tracker:{...}}}; tolerate documented wrapper variants.
    const t=response?.data?.tracker || response?.data || response?.tracker || response;
    const diagnostics={requestedTracker:tracker,returnedTracker:t?.token||null,state:t?.state||null,environment:t?.environment||null,mode:t?.mode||null,intent:t?.intent||null,baseCurrency:t?.purchase_totals?.base_amount?.currency||null,quoteCurrency:t?.purchase_totals?.quote_amount?.currency||null,baseAmount:t?.purchase_totals?.base_amount?.amount??null,quoteAmount:t?.purchase_totals?.quote_amount?.amount??null,reporterStatus:response?.status?.message||null};
    if(!t || t.token!==tracker || t.state!=='TRACKER_ENDED') {
        console.error('Safepay tracker not in paid terminal state:',diagnostics);
        throw new Error('Safepay tracker is not confirmed as TRACKER_ENDED. Check Vercel logs for tracker diagnostics.');
    }
    if(t.environment !== (process.env.SAFEPAY_ENV==='production'?'production':'sandbox') || t.mode!=='payment') {
        console.error('Safepay tracker environment/mode mismatch:',diagnostics);
        throw new Error('Safepay payment environment or mode mismatch.');
    }
    const totals=t.purchase_totals;
    const quote=[totals?.base_amount,totals?.quote_amount].find(v=>v && String(v.currency).toUpperCase()==='USD');
    if(!quote || !Number.isSafeInteger(Number(quote.amount)) || Number(quote.amount)<=0) {
        console.error('Safepay tracker USD totals missing/invalid:',diagnostics);
        throw new Error('Safepay USD payment totals are missing or invalid.');
    }
    await workerCall('/internal/payment/complete',{tracker,amountMinor:Number(quote.amount),currency:'USD'});
    console.log('Safepay payment verified and plan activation forwarded:',{...diagnostics,amountMinor:Number(quote.amount)});
    return true;
}
function findTracker(value) {
    if(typeof value==='string'&&value.startsWith('track_')) return value;
    if(!value||typeof value!=='object') return '';
    if(typeof value.token==='string'&&value.token.startsWith('track_')) return value.token;
    for(const v of Object.values(value)){const found=findTracker(v);if(found)return found;}
    return '';
}
app.post('/api/payments/create', async (req,res)=>{
    try {
        if(!process.env.SAFEPAY_API_KEY||!process.env.SAFEPAY_SECRET_KEY) return res.status(503).json({success:false,message:'Safepay keys are not configured on Vercel.'});
        if(!PLAN_WORKER_URL||!BUILD_API_SECRET) return res.status(503).json({success:false,message:'Plan service is not configured.'});
        const auth=req.get('Authorization')||''; if(!/^Bearer \S+$/.test(auth)) return res.status(401).json({success:false,message:'Login required.'});
        const me=await axios.get(PLAN_WORKER_URL+'/me',{headers:{Authorization:auth},timeout:12000});
        const user=me.data?.user; if(!user?.id) return res.status(401).json({success:false,message:'Please login again.'});
        const requestedPlanId=String(req.body?.planId||'');
        let plan=null;
        if (/^remove_ads_(1month|2month|4month)$/.test(requestedPlanId)) {
            const adsPlansResponse=await axios.get(PLAN_WORKER_URL+'/remove-ads/plans',{timeout:10000});
            plan=(adsPlansResponse.data?.plans||[]).find(p=>p.id===requestedPlanId&&p.enabled!==false&&Number(p.priceUSD)>0);
        } else {
            const plansResponse=await axios.get(PLAN_WORKER_URL+'/plans',{timeout:10000});
            plan=(plansResponse.data?.plans||[]).find(p=>p.id===requestedPlanId&&p.enabled&&Number(p.priceUSD)>0);
        }
        if(!plan) return res.status(400).json({success:false,message:'Selected plan is unavailable.'});
        const orderId='was_'+crypto.randomBytes(16).toString('hex');
        const amount=Math.round(Number(plan.priceUSD)*100);
        const trackerResponse=await axios.post(SAFEPAY_HOST+'/order/payments/v3/',{merchant_api_key:process.env.SAFEPAY_API_KEY,intent:'CYBERSOURCE',mode:'payment',currency:'USD',amount,metadata:{source:'custom',order_id:orderId}}, {headers:sfpySecretHeaders(),timeout:20000});
        const trackerData=trackerResponse.data?.data||trackerResponse.data;
        const tracker=trackerData?.tracker?.token||trackerData?.tracker?.token;
        if(!tracker||!tracker.startsWith('track_')) throw new Error('Safepay did not return a valid payment tracker.');
        const tokenResponse=await axios.post(SAFEPAY_HOST+'/client/passport/v1/token',{}, {headers:sfpySecretHeaders(),timeout:15000});
        const tbt=tokenResponse.data?.data||tokenResponse.data?.token;
        if(typeof tbt!=='string'||!tbt) throw new Error('Safepay authentication token was not returned.');
        const redirectUrl='https://apk-backend-ujf8.vercel.app/api/payments/return';
        const cancelUrl='https://apk-backend-ujf8.vercel.app/api/payments/return?cancel=1';
        await workerCall('/internal/payment/create',{orderId,tracker,userId:user.id,planId:plan.id,amountUSD:Number(plan.priceUSD)});
        const checkout=new URL(SAFEPAY_CHECKOUT_HOST+'/embedded/');
        checkout.searchParams.set('tracker',tracker); checkout.searchParams.set('tbt',tbt);
        checkout.searchParams.set('environment',process.env.SAFEPAY_ENV==='production'?'production':'sandbox');
        checkout.searchParams.set('source','hosted'); checkout.searchParams.set('redirect_url',redirectUrl); checkout.searchParams.set('cancel_url',cancelUrl);
        return res.json({success:true,checkoutUrl:checkout.toString(),orderId});
    } catch(e) {
        const providerData=e.response?.data;
        const providerMessage=providerData?.message||providerData?.status?.message||providerData?.error?.message||e.message||'Could not start Safepay checkout.';
        console.error('Safepay checkout create failed:',providerData||e.message);
        return res.status(e.status||e.response?.status||502).json({success:false,message:String(providerMessage).slice(0,500),providerStatus:e.response?.status||null});
    }
});
app.post('/api/payments/webhook', async (req,res)=>{
    try {
        const secret=process.env.SAFEPAY_WEBHOOK_SECRET; const signature=req.get('X-SFPY-SIGNATURE')||'';
        if(!secret||!req.rawBody||!signature) return res.status(400).send('Webhook signature configuration missing.');
        const expected=crypto.createHmac('sha512',secret).update(req.rawBody).digest('hex');
        const a=Buffer.from(expected,'hex'), b=Buffer.from(signature,'hex');
        if(a.length!==b.length||!crypto.timingSafeEqual(a,b)) return res.status(400).send('Invalid webhook signature.');
        const event=JSON.parse(req.rawBody.toString('utf8'));
        if(event.type==='payment.succeeded' && event.data?.success===true){
            const tracker=findTracker(event.data?.tracker || event.data); if(!tracker) return res.status(400).send('Tracker missing.');
            await activateVerifiedTracker(tracker);
        }
        return res.status(200).json({received:true});
    } catch(e) { console.error('Safepay webhook failed:',e.response?.data||e.message); return res.status(500).send('Webhook processing failed.'); }
});
app.get('/api/payments/return', async (req,res)=>{
    const tracker=String(req.query.tracker||'');
    if(req.query.cancel) return res.status(200).send('<!doctype html><meta name="viewport" content="width=device-width"><title>Payment cancelled</title><h2>Payment cancelled</h2><p>You can close this page and return to Web App Studio.</p>');
    try {
        if(!/^track_[A-Za-z0-9-]{8,100}$/.test(tracker)) throw new Error('Payment reference is missing.');
        await activateVerifiedTracker(tracker);
        return res.status(200).send('<!doctype html><meta name="viewport" content="width=device-width"><title>Payment confirmed</title><h2>Payment confirmed</h2><p>Your Web App Studio plan has been activated. Return to the editor and reopen your profile to refresh your plan.</p>');
    } catch(e) { console.error('Safepay return verification pending:',e.response?.data||e.message); return res.status(200).send('<!doctype html><meta name="viewport" content="width=device-width"><title>Payment processing</title><h2>Payment is being verified</h2><p>Do not pay again. Return to Web App Studio and refresh your profile in a moment. If the plan does not activate, contact support with your Safepay tracker reference.</p>'); }
});

app.post('/api/r2-upload-url', async (req, res) => {
    try {
        const requiredEnv = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
        const missingEnv = requiredEnv.filter((name) => !process.env[name]);
        if (missingEnv.length) {
            return res.status(500).json({
                success: false,
                error: `Missing R2 environment variables: ${missingEnv.join(', ')}`
            });
        }

        const { buildId } = req.body || {};

        if (!buildId) {
            return res.status(400).json({ success: false, error: 'buildId is required' });
        }

        // File ka naam R2 mein kaisa hoga (e.g. uploads/1234-5678.zip)
        const fileKey = `uploads/${buildId}.zip`;

        // Ek temporary upload link banayein jo 10 minute tak valid ho
        const command = new PutObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: fileKey,
            ContentType: 'application/zip',
        });

        const uploadUrl = await getSignedUrl(r2Client, command, { expiresIn: 600 });

        return res.json({
            success: true,
            uploadUrl: uploadUrl,
            fileKey: fileKey
        });

    } catch (error) {
        console.error('R2 Upload URL Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
});


// ============================================================
// [NEW] R2 UPLOAD COMPLETE & TRIGGER BUILD
// Frontend upload complete hone ke baad ye chhoti request bhejega
// ============================================================

app.post('/api/r2-upload-complete', async (req, res) => {
    let reserved = false;
    try {
        const { buildId, fileKey, appName, packageName, adMob, appIcon, buildType, aabSigning, versionCode, versionName } = req.body;

        if (typeof buildId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(buildId) || !fileKey) {
            return res.status(400).json({ success: false, error: 'buildId and fileKey are required' });
        }

        if (!GITHUB_TOKEN) {
            return res.status(500).json({ success: false, error: 'GITHUB_TOKEN is not configured.' });
        }

        // Only allow the ZIP belonging to this build ID.
        const expectedFileKey = `uploads/${buildId}.zip`;
        if (fileKey !== expectedFileKey) {
            return res.status(400).json({
                success: false,
                error: 'Invalid R2 fileKey for this buildId.'
            });
        }

        const requiredEnv = [
            'R2_ACCOUNT_ID',
            'R2_ACCESS_KEY_ID',
            'R2_SECRET_ACCESS_KEY',
            'R2_BUCKET_NAME'
        ];
        const missingEnv = requiredEnv.filter((name) => !process.env[name]);
        if (missingEnv.length) {
            return res.status(500).json({
                success: false,
                error: `Missing R2 environment variables: ${missingEnv.join(', ')}`
            });
        }

        const parsedVersionCode = Number(versionCode);
        if (!Number.isInteger(parsedVersionCode) || parsedVersionCode < 1 || parsedVersionCode > 2100000000) {
            return res.status(400).json({ success: false, error: 'Invalid versionCode; use an integer from 1 to 2100000000.' });
        }
        const config = {
            buildId,
            deviceId: String(req.body.deviceId || '').slice(0, 128),
            appName: String(appName || 'App').slice(0, 60),
            packageName: packageName || 'com.example.app',
            versionCode: parsedVersionCode,
            versionName: String(versionName || '1.0.0').slice(0, 32),
            adMob: normalizeAdMob(adMob),
            r2ZipKey: fileKey,
            iconPath: null
        };

        // Upload the selected launcher icon separately to R2. The icon is
        // intentionally not placed in the GitHub dispatch payload because
        // GitHub repository_dispatch payloads have a small size limit.
        let iconDownloadUrl = null;
        if (appIcon && typeof appIcon === 'string') {
            const iconMatch = appIcon.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
            if (!iconMatch) {
                return res.status(400).json({
                    success: false,
                    error: 'App icon must be a valid PNG, JPG or WebP data URL.'
                });
            }

            const iconBuffer = Buffer.from(iconMatch[2], 'base64');
            if (!iconBuffer.length || iconBuffer.length > 10 * 1024 * 1024) {
                return res.status(400).json({
                    success: false,
                    error: 'App icon must be between 1 byte and 10 MB.'
                });
            }

            const extension = iconMatch[1] === 'jpeg' ? 'jpg' : iconMatch[1];
            const iconKey = `icons/${buildId}/app-icon.${extension}`;
            await r2Client.send(new PutObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME,
                Key: iconKey,
                Body: iconBuffer,
                ContentType: `image/${iconMatch[1] === 'jpg' ? 'jpeg' : iconMatch[1]}`
            }));

            const iconCommand = new GetObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME,
                Key: iconKey
            });
            iconDownloadUrl = await getSignedUrl(
                r2Client,
                iconCommand,
                { expiresIn: 3600 }
            );
            config.iconPath = `app-icon.${extension}`;
        }

        // GitHub Actions cannot access Vercel environment variables.
        // Create a temporary signed GET URL so the workflow can fetch
        // the ZIP directly from R2 without exposing R2 credentials.
        const downloadCommand = new GetObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: fileKey
        });
        const downloadUrl = await getSignedUrl(
            r2Client,
            downloadCommand,
            { expiresIn: 3600 }
        );

        let keystoreDownloadUrl = null;
        let signingPayload = null;
        if (buildType === 'aab') {
            if (!aabSigning || typeof aabSigning.keystoreBase64 !== 'string' || !aabSigning.storePassword || !aabSigning.keyAlias || !aabSigning.keyPassword) {
                return res.status(400).json({ success: false, error: 'AAB signing details are incomplete.' });
            }
            const keyBuffer = Buffer.from(aabSigning.keystoreBase64, 'base64');
            if (!keyBuffer.length || keyBuffer.length > 2 * 1024 * 1024) {
                return res.status(400).json({ success: false, error: 'Keystore must be between 1 byte and 2 MB.' });
            }
            const vaultKeyText = process.env.AAB_VAULT_MASTER_KEY || '';
            const vaultKey = Buffer.from(vaultKeyText, 'base64');
            if (vaultKey.length !== 32) {
                return res.status(500).json({ success: false, error: 'AAB_VAULT_MASTER_KEY must be configured as a base64-encoded 32-byte key in the backend.' });
            }
            const signingRecord = JSON.stringify({
                keystoreBase64: keyBuffer.toString('base64'),
                keystoreName: String(aabSigning.keystoreName || 'release-key.jks').replace(/[^a-zA-Z0-9._-]/g, '_'),
                keystoreType: String(aabSigning.keystoreType || (/\.(p12|pfx)$/i.test(aabSigning.keystoreName || '') ? 'PKCS12' : 'JKS')).toUpperCase(),
                storePassword: String(aabSigning.storePassword),
                keyAlias: String(aabSigning.keyAlias),
                keyPassword: String(aabSigning.keyPassword)
            });
            const nonce = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey, nonce);
            const ciphertext = Buffer.concat([cipher.update(signingRecord, 'utf8'), cipher.final()]);
            const encryptedRecord = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
            const keyObject = `signing/${buildId}/release-key.enc`;
            await r2Client.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: keyObject, Body: encryptedRecord, ContentType: 'application/octet-stream' }));
            keystoreDownloadUrl = await getSignedUrl(r2Client, new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: keyObject }), { expiresIn: 3600 });
            signingPayload = { encryptedSigningDownloadUrl: keystoreDownloadUrl };
        }

        // Reserve only after validation and before dispatch.
        await reservePlanBuild(req, buildId, buildType === 'aab' ? 'aab' : 'apk');
        reserved = true;

        // GitHub dispatch trigger karein
        await github.post(`${API}/dispatches`, {
            event_type: 'build_apk',
            client_payload: {
                buildId,
                config,
                fileKey,
                downloadUrl,
                iconDownloadUrl,
                buildType: buildType === 'aab' ? 'aab' : 'apk',
                signing: signingPayload,
                source: 'r2'
            }
        });

        return res.json({
            success: true,
            buildId,
            message: buildType === 'aab' ? 'Signed AAB build started successfully.' : 'APK build started successfully.'
        });

    } catch (error) {
        if (reserved) await finishPlanBuild(req.body.buildId, 'failed');
        console.error('R2 Complete Error:', error.response?.data || error.message);
        return res.status(error.status || 500).json({ 
            success: false, 
            error: error.response?.data?.message || error.message 
        });
    }
});


// ============================================================
// APK BUILD ENDPOINT (Legacy - Direct files)
// ============================================================

app.post('/api/cloud-build-apk', async (req, res) => {
    // Prevent bypass of the authenticated, metered build route.
    return res.status(403).json({success:false, error:'Use the authenticated R2 build route.'});
    let branch = null;
    let buildId = null;

    try {
        if (!GITHUB_TOKEN) {
            return res.status(500).json({
                success: false,
                error: 'GITHUB_TOKEN is not configured.'
            });
        }

        const { appName, packageName, iconBase64: appIcon, files } = req.body;
        const versionCode = Number(req.body.versionCode ?? 1);
        if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2100000000) {
            return res.status(400).json({ success: false, error: 'Invalid versionCode.' });
        }
        let adMob;
        try { adMob = normalizeAdMob(req.body.adMob); }
        catch (error) { return res.status(400).json({ success: false, error: error.message }); }

        if (!appName || !packageName || !files) {
            return res.status(400).json({
                success: false,
                error: 'App name, package name and project files are required.'
            });
        }

        if (
            !/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(packageName)
        ) {
            return res.status(400).json({
                success: false,
                error: 'Invalid package name. Example: com.example.myapp'
            });
        }

        let projectFiles = flattenFiles(files);

        if (!projectFiles.some(file => file.path === 'index.html')) {
            return res.status(400).json({
                success: false,
                error: 'Project must contain a root index.html file.'
            });
        }

        // Preserve project files verbatim. The workflow installs the native SDK
        // and injects the runtime bridge into build assets when enabled.

        buildId = crypto.randomUUID();
        branch = `build-${buildId}`;
        const buildFolder = `.build-input/${buildId}`;

        const config = {
            buildId,
            appName: String(appName).slice(0, 60),
            packageName,
            versionCode,
            versionName: String(req.body.versionName || '1.0.0'),
            iconPath: null
        };

        const entries = [];
        let totalBytes = 0;
        // [CHANGE 4] 50 MB -> 100 MB
        const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

        // Upload project files.
        for (const file of projectFiles) {
            let blobContent;
            let byteLength;

            if (isBinaryContent(file.content)) {
                // Binary asset: decode -> re-encode base64 (lossless)
                const base64 = extractBase64Content(file.content);
                const buffer = Buffer.from(base64, 'base64');
                byteLength = buffer.length;
                blobContent = buffer.toString('base64');
            } else {
                // Text asset
                byteLength = Buffer.byteLength(file.content, 'utf8');
                blobContent = Buffer.from(file.content, 'utf8').toString('base64');
            }

            totalBytes += byteLength;

            if (totalBytes > MAX_UPLOAD_BYTES) {
                throw new Error(
                    'Project is too large for this upload endpoint. Maximum supported size is 100 MB.'
                );
            }

            const sha = await createBlob(blobContent, 'base64');

            entries.push({
                path: `${buildFolder}/project/${file.path}`,
                mode: '100644',
                type: 'blob',
                sha
            });
        }

        // Upload optional app icon.
        if (appIcon && typeof appIcon === 'string') {
            const match = appIcon.match(
                /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/
            );

            if (!match) {
                throw new Error('App icon must be PNG, JPG or WebP.');
            }

            const iconBuffer = Buffer.from(match[2], 'base64');

            if (totalBytes + iconBuffer.length > MAX_UPLOAD_BYTES) {
                throw new Error(
                    'Project and icon exceed the 100 MB upload limit.'
                );
            }

            totalBytes += iconBuffer.length;

            const extension = match[1] === 'jpeg' ? 'jpg' : match[1];
            const iconPath = `${buildFolder}/app-icon.${extension}`;

            const iconSha = await createBlob(
                iconBuffer.toString('base64'),
                'base64'
            );

            entries.push({
                path: iconPath,
                mode: '100644',
                type: 'blob',
                sha: iconSha
            });

            config.iconPath = `app-icon.${extension}`;
        }

        // Save build configuration.
        const configSha = await createBlob(
            Buffer.from(JSON.stringify(config), 'utf8').toString('base64'),
            'base64'
        );

        entries.push({
            path: `${buildFolder}/build-config.json`,
            mode: '100644',
            type: 'blob',
            sha: configSha
        });

        // Get repository default branch.
        const repoInfo = await github.get(API);
        const defaultBranch = repoInfo.data.default_branch;

        const refResponse = await github.get(
            `${API}/git/ref/heads/${defaultBranch}`
        );

        const parentSha = refResponse.data.object.sha;

        const commitResponse = await github.get(
            `${API}/git/commits/${parentSha}`
        );

        // Create temporary build tree.
        const treeResponse = await github.post(`${API}/git/trees`, {
            base_tree: commitResponse.data.tree.sha,
            tree: entries
        });

        // Create temporary commit.
        const commit = await github.post(`${API}/git/commits`, {
            message: `Temporary APK build ${buildId}`,
            tree: treeResponse.data.sha,
            parents: [parentSha]
        });

        // Create temporary branch.
        await github.post(`${API}/git/refs`, {
            ref: `refs/heads/${branch}`,
            sha: commit.data.sha
        });

        // Trigger GitHub Actions.
        await github.post(`${API}/dispatches`, {
            event_type: 'build_apk',
            client_payload: {
                buildId,
                ref: branch
            }
        });

        return res.json({
            success: true,
            buildId,
            message: 'APK build started successfully.'
        });

    } catch (error) {
        const githubError = error.response?.data;

        // Detailed logging taake actual reason pata chale
        console.error('APK BUILD ERROR:', {
            message: error.message,
            status: error.response?.status,
            githubError: githubError,
            buildId: buildId || null
        });

        // [CHANGE 5] Meaningful HTTP status
        let statusCode = 500;
        let errorMessage =
            error.response?.data?.message ||
            error.message ||
            'Could not start APK build.';

        if (error.response?.status === 401 || error.response?.status === 403) {
            statusCode = 502;
            errorMessage = 'GitHub authentication failed. Check GITHUB_TOKEN permissions.';
        } else if (error.response?.status === 404) {
            statusCode = 502;
            errorMessage = 'GitHub repository not found. Check GITHUB_REPO.';
        } else if (error.response?.status === 422) {
            statusCode = 502;
            errorMessage = 'GitHub rejected the request. The repository may be empty or the token lacks permissions.';
        } else if (error.message?.includes('too large')) {
            statusCode = 413;
        }

        const payload = {
            success: false,
            error: errorMessage
        };

        if (buildId) {
            payload.buildId = buildId;
        }

        return res.status(statusCode).json(payload);
    }
});

// ============================================================
// APK BUILD STATUS + GITHUB ACTIONS FAILURE DIAGNOSTICS
// Returns the failed workflow/job/step and extracts structured
// error details from GitHub Actions logs (supports both ZIP
// archives and plain-text redirected responses).
// ============================================================
function stripAnsiAndTimestamps(line) {
    return String(line || '')
        .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
        .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/, '')
        .trimEnd();
}

function extractGitHubLogText(rawData) {
    if (!rawData) return '';
    const buffer = Buffer.isBuffer(rawData)
        ? rawData
        : (typeof rawData === 'string' ? Buffer.from(rawData, 'utf8') : Buffer.from(rawData));
    if (!buffer.length) return '';

    // GitHub's /actions/jobs/{id}/logs endpoint redirects to a signed URL that
    // may return either plain UTF-8 text (single job log) or a ZIP archive.
    const isZip = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
    if (!isZip) {
        return buffer.toString('utf8');
    }

    const texts = [];
    let eocd = -1;
    for (let i = Math.max(0, buffer.length - 65557); i <= buffer.length - 22; i++) {
        if (buffer.readUInt32LE(i) === 0x06054b50) eocd = i;
    }
    if (eocd < 0) return buffer.toString('utf8');

    const entries = buffer.readUInt16LE(eocd + 10);
    let offset = buffer.readUInt32LE(eocd + 16);
    for (let n = 0; n < entries && offset + 46 <= buffer.length; n++) {
        if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
        const method = buffer.readUInt16LE(offset + 10);
        const compressedSize = buffer.readUInt32LE(offset + 20);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const extraLength = buffer.readUInt16LE(offset + 30);
        const commentLength = buffer.readUInt16LE(offset + 32);
        const localOffset = buffer.readUInt32LE(offset + 42);
        const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + extraLength + commentLength;
        if (!/\.txt$/i.test(name) || localOffset + 30 > buffer.length) continue;
        if (buffer.readUInt32LE(localOffset) !== 0x04034b50) continue;
        const localNameLength = buffer.readUInt16LE(localOffset + 26);
        const localExtraLength = buffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
        try {
            const content = method === 0 ? compressed : (method === 8 ? zlib.inflateRawSync(compressed) : null);
            if (content) texts.push(`===== ${name} =====\n${content.toString('utf8')}`);
        } catch (_) {}
    }
    return texts.length ? texts.join('\n') : buffer.toString('utf8');
}

function inferPossibleBuildCause(errorText, failedSteps = []) {
    const combined = `${failedSteps.join(' ')}\n${errorText || ''}`;
    if (!combined.trim()) return '';

    if (/Font Awesome is used in this project, but no local font files|No font files in APK assets/i.test(combined)) {
        return 'Font Awesome icons were detected in the project, but their local webfont files (.woff2/.ttf) were not bundled into APK assets.';
    }
    if (/_generated\/tailwind\.css is missing or empty|Tailwind CDN script still present/i.test(combined)) {
        return 'Offline Tailwind CSS generation failed or the external Tailwind CDN script remained in index.html.';
    }
    if (/root index\.html is empty or missing|Index HTML exists:\s*False|index\.html is missing/i.test(combined)) {
        return 'The project archive did not contain a valid root index.html entry file.';
    }
    if (/Could not resolve all files for configuration|Could not GET|Connection timed out|Read timed out|UnknownHostException/i.test(combined)) {
        return 'Gradle could not download an Android/Maven dependency due to a network or repository issue.';
    }
    if (/Manifest merger failed|Attribute application@|AndroidManifest\.xml/i.test(combined)) {
        return 'AndroidManifest.xml configuration conflict (often caused by invalid package name, AdMob App ID, or SDK version mismatch).';
    }
    if (/AAPT:\s*error:|resource .* not found|Execution failed for task ':app:merge.*Resources'|Execution failed for task ':app:process.*Resources'/i.test(combined)) {
        return 'Android resource compilation (AAPT) failed — check app icon format, XML resources, or asset filenames.';
    }
    if (/Execution failed for task ':app:compile.*JavaWithJavac'|Execution failed for task ':app:compile.*Kotlin'|cannot find symbol|package .* does not exist/i.test(combined)) {
        return 'Native Android Java/Kotlin compilation failed inside the generated wrapper project.';
    }
    if (/Execution failed for task ':app:lintVital|Lint found fatal errors/i.test(combined)) {
        return 'Android Lint reported a fatal issue during release APK verification.';
    }
    if (/Keystore|signingConfig|Failed to read key|jarsigner|apksigner/i.test(combined)) {
        return 'APK signing failed due to invalid or missing keystore credentials.';
    }
    if (/No space left on device|OutOfMemoryError|Java heap space/i.test(combined)) {
        return 'The GitHub Actions runner ran out of memory or disk space while building the APK.';
    }
    if (/R2_ACCOUNT_ID|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|r2_zip_url|403 Forbidden|404 Not Found/i.test(combined) && /Download and Prepare R2 Build Input/i.test(combined)) {
        return 'GitHub Actions could not download the uploaded project ZIP from Cloudflare R2 (expired URL or storage credentials issue).';
    }
    if (/process completed with exit code 1/i.test(combined) && failedSteps.length) {
        return `Step "${failedSteps[0]}" exited with a non-zero status code; inspect the extracted log lines above for the exact failure.`;
    }
    return '';
}

function analyzeGitHubBuildLogs(logText, failedSteps = []) {
    const rawLines = String(logText || '')
        .split(/\r?\n/)
        .map(stripAnsiAndTimestamps)
        .filter(line => line.trim().length > 0);

    if (!rawLines.length) {
        return {
            errorMessage: '',
            logLines: [],
            errorDetails: '',
            possibleCause: inferPossibleBuildCause('', failedSteps)
        };
    }

    // Isolate the section around ##[error] or the failed step if present
    let focusedLines = rawLines;
    const ghErrorIndices = [];
    for (let i = 0; i < rawLines.length; i++) {
        if (/^##\[error\]/i.test(rawLines[i])) {
            ghErrorIndices.push(i);
        }
    }

    if (failedSteps.length) {
        const primaryStep = failedSteps[0].toLowerCase();
        const stepStart = rawLines.findIndex(l => l.toLowerCase().includes(primaryStep));
        if (stepStart >= 0) {
            focusedLines = rawLines.slice(Math.max(0, stepStart - 2));
        }
    }

    const strongErrorPattern = /(^##\[error\]|\bERROR:|\bFATAL:|\bException:|\bFAILURE:|Execution failed for task|AAPT:\s*error:|SyntaxError:|ReferenceError:|TypeError:|SystemExit:|raise SystemExit|Manifest merger failed|Could not resolve|cannot find symbol|No space left on device|OutOfMemoryError|Process completed with exit code [1-9]\d*)/i;
    const generalErrorPattern = /(^|\s)(error:|error\b|fatal:|exception|failed|failure|missing:|execution failed|could not|cannot find|not found|permission denied|timed out|invalid)(\s|:|$)/i;

    let primaryErrorMessage = '';
    for (let i = 0; i < focusedLines.length; i++) {
        const cleanLine = focusedLines[i].replace(/^##\[error\]\s*/i, '').trim();
        if (strongErrorPattern.test(focusedLines[i]) && !/^Process completed with exit code/i.test(cleanLine)) {
            primaryErrorMessage = cleanLine;
            break;
        }
    }
    if (!primaryErrorMessage && ghErrorIndices.length) {
        primaryErrorMessage = rawLines[ghErrorIndices[0]].replace(/^##\[error\]\s*/i, '').trim();
    }

    const selectedIndices = new Set();
    for (let i = 0; i < focusedLines.length; i++) {
        if (strongErrorPattern.test(focusedLines[i]) || generalErrorPattern.test(focusedLines[i])) {
            const from = Math.max(0, i - 3);
            const to = Math.min(focusedLines.length - 1, i + 5);
            for (let j = from; j <= to; j++) {
                selectedIndices.add(j);
            }
        }
    }

    let extractedLines = [];
    if (selectedIndices.size > 0) {
        const sortedIdx = Array.from(selectedIndices).sort((a, b) => a - b);
        extractedLines = sortedIdx.map(idx => focusedLines[idx].replace(/^##\[error\]\s*/i, '[ERROR] '));
    } else {
        extractedLines = focusedLines.slice(-60).map(l => l.replace(/^##\[error\]\s*/i, '[ERROR] '));
    }

    // Deduplicate consecutive identical lines while preserving order
    const dedupedLines = [];
    for (const line of extractedLines) {
        if (dedupedLines[dedupedLines.length - 1] !== line) {
            dedupedLines.push(line);
        }
    }

    const finalLines = dedupedLines.slice(-80);
    if (!primaryErrorMessage && finalLines.length) {
        primaryErrorMessage = finalLines.find(l => /error|failed|exception|fatal/i.test(l)) || finalLines[finalLines.length - 1];
    }

    const errorDetails = finalLines.join('\n').slice(-18000);
    const possibleCause = inferPossibleBuildCause(`${primaryErrorMessage}\n${errorDetails}`, failedSteps);

    return {
        errorMessage: primaryErrorMessage,
        logLines: finalLines,
        errorDetails,
        possibleCause
    };
}

app.post('/api/r2-delete-signing', async (req, res) => {
    try {
        const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const expected = String(process.env.AAB_VAULT_MASTER_KEY || '');
        if (!expected || supplied !== expected) return res.status(401).json({ success: false, error: 'Unauthorized.' });
        const buildId = String((req.body || {}).buildId || '');
        if (!/^[a-f0-9-]{36}$/i.test(buildId)) return res.status(400).json({ success: false, error: 'Invalid build ID.' });
        await r2Client.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: `signing/${buildId}/release-key.enc` }));
        return res.json({ success: true, message: 'Temporary encrypted signing package deleted.' });
    } catch (error) {
        console.error('Signing cleanup error:', error.message);
        return res.status(500).json({ success: false, error: 'Could not delete temporary signing package.' });
    }
});


// ============================================================
// WEB APP STUDIO PUSH NOTIFICATION DELIVERY (FCM HTTP v1)
// Device tokens are stored in Cloudflare R2, not Vercel memory.
// Secrets required in Vercel: FCM_SERVICE_ACCOUNT_JSON and
// BUILD_EVENT_SECRET. R2 credentials are the existing R2 settings.
// ============================================================
function wasSafeDeviceId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(value);
}
function wasDeviceObjectKey(deviceId) {
    return 'notifications/devices/' + crypto.createHash('sha256').update(deviceId).digest('hex') + '.json';
}
async function wasReadR2Text(key) {
    const result = await r2Client.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
    if (!result.Body) return null;
    const chunks = [];
    for await (const chunk of result.Body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
}
function wasBase64Url(value) {
    return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
let wasFcmCachedToken = null;
let wasFcmCachedUntil = 0;
async function wasGetFcmAccessToken() {
    if (wasFcmCachedToken && Date.now() < wasFcmCachedUntil - 60000) return wasFcmCachedToken;
    const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error('FCM_SERVICE_ACCOUNT_JSON is not configured in Vercel.');
    let account;
    try { account = JSON.parse(raw); } catch (_) { throw new Error('FCM_SERVICE_ACCOUNT_JSON is not valid JSON.'); }
    if (!account.client_email || !account.private_key || !account.project_id) throw new Error('FCM service account is missing client_email, private_key or project_id.');
    const now = Math.floor(Date.now() / 1000);
    const header = wasBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = wasBase64Url(JSON.stringify({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
    const unsigned = header + '.' + claim;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), account.private_key);
    const assertion = unsigned + '.' + wasBase64Url(signature);
    const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) throw new Error('Google OAuth token request failed: ' + (data.error_description || data.error || response.status));
    wasFcmCachedToken = data.access_token;
    wasFcmCachedUntil = Date.now() + Number(data.expires_in || 3600) * 1000;
    return wasFcmCachedToken;
}
async function wasSendFcm(deviceToken, appName, buildType, buildId) {
    const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
    if (!raw) return { sent: false, reason: 'fcm_not_configured' };
    const account = JSON.parse(raw);
    const accessToken = await wasGetFcmAccessToken();
    const appLabel = String(appName || 'Your app').slice(0, 60);
    const kind = String(buildType || 'apk').toUpperCase() === 'AAB' ? 'AAB' : 'APK';
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: {
            token: deviceToken,
            notification: { title: 'Web App Studio', body: `${appLabel} · ${kind} build complete` },
            data: { type: 'build_complete', buildId: String(buildId), appName: appLabel, buildType: kind.toLowerCase() },
            android: { priority: 'HIGH', notification: { channel_id: 'web_app_studio_builds', tag: 'was-build-' + String(buildId) } }
        } })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('FCM send failed: ' + (payload.error?.message || response.status));
    return { sent: true, messageName: payload.name || null };
}

app.post('/api/notifications/register', async (req, res) => {
    try {
        const { deviceId, fcmToken, appPackage } = req.body || {};
        if (!wasSafeDeviceId(deviceId) || typeof fcmToken !== 'string' || fcmToken.length < 40 || fcmToken.length > 4096) {
            return res.status(400).json({ success: false, error: 'A valid deviceId and FCM token are required.' });
        }
        const required = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
        const missing = required.filter(name => !process.env[name]);
        if (missing.length) return res.status(503).json({ success: false, error: 'R2 notification storage is not configured: ' + missing.join(', ') });
        const record = { deviceId, fcmToken, appPackage: String(appPackage || '').slice(0, 160), updatedAt: new Date().toISOString() };
        await r2Client.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: wasDeviceObjectKey(deviceId), Body: JSON.stringify(record), ContentType: 'application/json' }));
        return res.json({ success: true, registered: true });
    } catch (error) {
        console.error('FCM device registration failed:', error.message);
        return res.status(500).json({ success: false, error: 'Could not register notification device.' });
    }
});

app.post('/api/notifications/unregister', async (req, res) => {
    try {
        const deviceId = String((req.body || {}).deviceId || '');
        if (!wasSafeDeviceId(deviceId)) return res.status(400).json({ success: false, error: 'A valid deviceId is required.' });
        await r2Client.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: wasDeviceObjectKey(deviceId) }));
        return res.json({ success: true, unregistered: true });
    } catch (error) {
        console.error('FCM device unregister failed:', error.message);
        return res.status(500).json({ success: false, error: 'Could not unregister notification device.' });
    }
});

// Called only by the GitHub Actions workflow. This works after the editor
// process has closed; GitHub Actions sends the event directly to Vercel.
app.post('/api/build-event', async (req, res) => {
    try {
        const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const expected = String(process.env.BUILD_EVENT_SECRET || '');
        if (!expected || supplied !== expected) return res.status(401).json({ success: false, error: 'Unauthorized build event.' });
        const body = req.body || {};
        const buildId = String(body.buildId || '');
        const deviceId = String(body.deviceId || '');
        const status = String(body.status || '').toLowerCase();
        if (!/^[a-f0-9-]{36}$/i.test(buildId) || !wasSafeDeviceId(deviceId) || !['success', 'failure', 'cancelled'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Invalid build event payload.' });
        }
        await finishPlanBuild(buildId, status === 'success' ? 'success' : 'failed');
        const appName = String(body.appName || 'Your app').slice(0, 60);
        const buildType = String(body.buildType || 'apk').toLowerCase() === 'aab' ? 'aab' : 'apk';
        if (status !== 'success') return res.json({ success: true, notification: 'not_sent', reason: status });
        const recordText = await wasReadR2Text(wasDeviceObjectKey(deviceId));
        if (!recordText) return res.json({ success: true, notification: 'not_sent', reason: 'device_not_registered' });
        const record = JSON.parse(recordText);
        const delivery = await wasSendFcm(record.fcmToken, appName, buildType, buildId);
        return res.json({ success: true, notification: delivery.sent ? 'sent' : 'not_configured', reason: delivery.reason || null });
    } catch (error) {
        console.error('Build notification event failed:', error.message);
        // Notification failure must never change the APK build result.
        return res.status(200).json({ success: false, notification: 'failed', error: error.message });
    }
});

app.get('/api/build-status/:buildId', async (req, res) => {
    try {
        const buildId = req.params.buildId;
        if (!/^[a-f0-9-]{36}$/i.test(buildId)) {
            return res.status(400).json({ success: false, error: 'Invalid build ID.' });
        }
        if (!GITHUB_TOKEN) {
            return res.status(500).json({ success: false, error: 'GITHUB_TOKEN is not configured.' });
        }

        const tag = `apk-${buildId}`;
        const requestedBuildType = String(req.query.buildType || 'apk').toLowerCase() === 'aab' ? 'aab' : 'apk';
        try {
            const releaseResponse = await github.get(`${API}/releases/tags/${tag}`, { timeout: 15000 });
            const assets = releaseResponse.data.assets || [];
            const apk = assets.find(asset => String(asset.name || '').toLowerCase().endsWith('.apk'));
            const aab = assets.find(asset => String(asset.name || '').toLowerCase().endsWith('.aab'));
            const selectedAsset = requestedBuildType === 'aab' ? aab : apk;

            // A release asset URL points directly to the file download, not the
            // GitHub Release page. Keep the exact published filename for mobile
            // download managers and local build history.
            if (selectedAsset) {
                // GitHub's asset digest and byte size describe the original uploaded binary.
                // Never substitute an Actions artifact archive or a release page for an AAB.
                const digest = String(selectedAsset.digest || '').toLowerCase();
                if (requestedBuildType === 'aab' && (!/^sha256:[0-9a-f]{64}$/.test(digest) || !Number.isSafeInteger(selectedAsset.size) || selectedAsset.size <= 0)) {
                    return res.json({ success: true, status: 'failed', error: 'AAB release is missing its SHA-256 digest or size. Rebuild with the updated workflow.' });
                }
                await finishPlanBuild(buildId, 'success');
                return res.json({
                    success: true,
                    status: 'completed',
                    buildType: requestedBuildType,
                    downloadUrl: selectedAsset.browser_download_url,
                    apkDownloadUrl: apk ? apk.browser_download_url : null,
                    aabDownloadUrl: aab ? aab.browser_download_url : null,
                    fileName: selectedAsset.name,
                    fileSize: selectedAsset.size,
                    sha256: digest.startsWith('sha256:') ? digest.slice(7) : ''
                });
            }
        } catch (error) {
            if (error.response?.status !== 404) throw error;
        }

        const runsResponse = await github.get(`${API}/actions/runs`, {
            params: { per_page: 100 },
            timeout: 15000
        });
        const runs = runsResponse.data?.workflow_runs || [];
        const run = runs.find(item =>
            item.display_title === `Build APK ${buildId}` ||
            (item.name === 'Build APK' && String(item.display_title || '').includes(buildId)) ||
            String(item.display_title || '').includes(buildId)
        );
        if (!run) {
            return res.json({
                success: true,
                status: 'queued',
                message: 'Your APK build is being prepared.'
            });
        }

        // Derive a useful step-based progress estimate from GitHub Actions.
        // GitHub does not expose byte-level Gradle progress; this is an
        // honest workflow-step percentage, not a fabricated compile percentage.
        if (run.status !== 'completed') {
            let currentStep = '';
            let progress = 0;
            try {
                const jobsResp = await github.get(`${API}/actions/runs/${run.id}/jobs`, {
                    params: { per_page: 50 },
                    timeout: 12000
                });
                const jobs = jobsResp.data?.jobs || [];
                const activeJob = jobs.find(j => j.status === 'in_progress') || jobs.find(j => j.status === 'queued') || jobs[0];
                const allSteps = jobs.flatMap(job => (job.steps || []).map(step => ({ ...step, jobName: job.name || '' })));
                const completedSteps = allSteps.filter(step =>
                    ['completed'].includes(step.status) &&
                    ['success', 'skipped'].includes(step.conclusion)
                ).length;
                const runningStep = allSteps.find(step => step.status === 'in_progress');
                const totalSteps = allSteps.length;
                if (totalSteps) {
                    progress = Math.max(0, Math.min(99, Math.round(
                        ((completedSteps + (runningStep ? 0.5 : 0)) / totalSteps) * 100
                    )));
                }
                if (runningStep && runningStep.name) {
                    currentStep = `${runningStep.jobName ? runningStep.jobName + ' → ' : ''}${runningStep.name}`;
                } else if (activeJob && activeJob.name) {
                    currentStep = activeJob.name;
                }
            } catch (_) {}

            return res.json({
                success: true,
                status: run.status === 'queued' ? 'queued' : 'building',
                message: run.status === 'queued' ? 'Your APK build is queued in GitHub Actions.' : 'Your APK is being generated.',
                currentStep,
                progress,
                workflowName: run.name || 'Build Real APK',
                runUrl: run.html_url
            });
        }

        if (run.conclusion === 'success') {
            if (requestedBuildType === 'aab') {
                return res.json({
                    success: true,
                    status: 'failed',
                    error: 'This Build.yml completed successfully but did not publish an AAB file. The current workflow only generates an APK.',
                    message: 'AAB build is not configured in the current GitHub Actions workflow.'
                });
            }
            // Release creation can lag a few seconds after the workflow completes.
            return res.json({
                success: true,
                status: 'building',
                message: 'Build succeeded; APK release is being published.',
                currentStep: 'Publishing APK Release...',
                progress: 99,
                workflowName: run.name || 'Build Real APK',
                runUrl: run.html_url
            });
        }

        await finishPlanBuild(buildId, 'failed');
        const workflowName = run.name || 'Build Real APK';
        const conclusion = run.conclusion || 'failure';
        let jobName = '';
        let failedSteps = [];
        let errorMessage = '';
        let logLines = [];
        let errorDetails = '';
        let possibleCause = '';
        let logsAvailable = false;

        try {
            const jobsResponse = await github.get(`${API}/actions/runs/${run.id}/jobs`, {
                params: { per_page: 100 },
                timeout: 15000
            });
            const jobs = jobsResponse.data?.jobs || [];
            const failedJobs = jobs.filter(job =>
                job.conclusion === 'failure' ||
                job.conclusion === 'cancelled' ||
                job.conclusion === 'timed_out'
            );
            const targetJob = failedJobs[0] || jobs[0];

            if (targetJob) {
                jobName = targetJob.name || '';
                failedSteps = (targetJob.steps || [])
                    .filter(step =>
                        step.conclusion === 'failure' ||
                        step.conclusion === 'cancelled' ||
                        step.conclusion === 'timed_out'
                    )
                    .map(step => step.name || 'Unnamed step');

                try {
                    const logResponse = await github.get(`${API}/actions/jobs/${targetJob.id}/logs`, {
                        responseType: 'arraybuffer',
                        maxContentLength: 20 * 1024 * 1024,
                        maxBodyLength: 20 * 1024 * 1024,
                        timeout: 45000
                    });
                    const allLogs = extractGitHubLogText(logResponse.data);
                    const parsed = analyzeGitHubBuildLogs(allLogs, failedSteps);
                    errorMessage = parsed.errorMessage;
                    logLines = parsed.logLines;
                    errorDetails = parsed.errorDetails;
                    possibleCause = parsed.possibleCause;
                    logsAvailable = Boolean(errorDetails || logLines.length);
                } catch (logError) {
                    const statusHint = logError.response?.status ? `HTTP ${logError.response.status}` : (logError.code || logError.message);
                    errorMessage = `GitHub job logs unavailable (${statusHint}).`;
                    errorDetails = errorMessage;
                    possibleCause = inferPossibleBuildCause('', failedSteps);
                }
            } else {
                errorMessage = `Workflow ended with conclusion "${conclusion}", but no job records were returned by GitHub.`;
                errorDetails = errorMessage;
            }
        } catch (jobsError) {
            const statusHint = jobsError.response?.status ? `HTTP ${jobsError.response.status}` : (jobsError.code || jobsError.message);
            errorMessage = `Could not retrieve failed GitHub Actions job details (${statusHint}).`;
            errorDetails = errorMessage;
        }

        if (!errorMessage) {
            errorMessage = conclusion === 'cancelled'
                ? 'The GitHub Actions workflow was cancelled before completion.'
                : conclusion === 'timed_out'
                    ? 'The GitHub Actions build exceeded the maximum allowed execution time.'
                    : 'GitHub Actions reported a failed workflow, but no specific error line was found in the logs.';
        }

        return res.json({
            success: true,
            status: 'failed',
            conclusion,
            message: `APK build failed (${conclusion}).`,
            workflowName,
            jobName,
            failedStep: failedSteps[0] || '',
            failedSteps,
            errorMessage,
            logLines,
            errorDetails: errorDetails || errorMessage,
            possibleCause,
            logsAvailable,
            runUrl: run.html_url
        });
    } catch (error) {
        const status = error.response?.status;
        console.error('BUILD STATUS ERROR:', error.response?.data || error.message);
        if (status === 401 || status === 403) {
            return res.status(502).json({
                success: false,
                error: 'GitHub API authentication or rate-limit error while checking build status.'
            });
        }
        return res.status(500).json({
            success: false,
            error: error.code === 'ECONNABORTED'
                ? 'Timed out while contacting GitHub Actions API.'
                : (error.message || 'Unexpected error checking build status.')
        });
    }
});

// ============================================================
// GROQ CHAT ENDPOINT
// EXISTING SERVER-KEY ENDPOINT PRESERVED
// ============================================================

app.post('/api/ai-chat', async (req, res) => {
    try {
        const GROQ_API_KEY = process.env.GROQ_API_KEY;

        if (!GROQ_API_KEY) {
            return res.status(500).json({
                error: 'GROQ_API_KEY is not configured on server.',
                provider: 'groq'
            });
        }

        const { messages } = req.body || {};

        if (!Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({
                error: 'Messages are required.',
                provider: 'groq'
            });
        }

        const response = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            {
                model: 'openai/gpt-oss-120b',
                messages,
                temperature: 0.7,
                max_tokens: 8192
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${GROQ_API_KEY}`
                },
                timeout: 120000
            }
        );

        return res.json({
            ...response.data,
            provider: 'groq',
            fallback: false
        });

    } catch (error) {
        console.error(
            'GROQ AI ERROR:',
            error.response?.data || error.message
        );

        return res.status(error.response?.status || 500).json({
            error:
                error.response?.data?.error?.message ||
                error.message ||
                'AI request failed.',
            provider: 'groq',
            fallback: false
        });
    }
});

// ============================================================
// OPENAI CHAT ENDPOINT
// EXISTING SERVER-KEY ENDPOINT PRESERVED
// ============================================================

app.post('/api/openai-chat', async (req, res) => {
    try {
        const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
        const OPENAI_MODEL = (
            process.env.OPENAI_MODEL || 'gpt-6-luna'
        ).trim();

        if (!OPENAI_API_KEY) {
            return res.status(500).json({
                error: 'OPENAI_API_KEY is not configured on server.',
                provider: 'openai'
            });
        }

        const { messages } = req.body || {};

        if (!Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({
                error: 'Messages are required.',
                provider: 'openai'
            });
        }

        if (messages.length > 40) {
            return res.status(400).json({
                error: 'Too many messages. Maximum 40 messages allowed.',
                provider: 'openai'
            });
        }

        for (const message of messages) {
            if (
                !message ||
                typeof message.content !== 'string' ||
                !['system', 'developer', 'user', 'assistant'].includes(message.role)
            ) {
                return res.status(400).json({
                    error: 'Invalid message format.',
                    provider: 'openai'
                });
            }

            if (message.content.length > 30000) {
                return res.status(400).json({
                    error: 'A message is too large.',
                    provider: 'openai'
                });
            }
        }

        console.log(`[OpenAI] Sending request using ${OPENAI_MODEL}`);

        const response = await axios.post(
            'https://api.openai.com/v1/chat/completions',
            {
                model: OPENAI_MODEL,
                messages,
                max_completion_tokens: 8192
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${OPENAI_API_KEY}`
                },
                timeout: 120000
            }
        );

        const answer = response.data?.choices?.[0]?.message?.content;

        if (!answer) {
            console.error('[OpenAI] Empty response:', response.data);

            return res.status(502).json({
                error: 'OpenAI returned an empty response.',
                provider: 'openai'
            });
        }

        console.log('[OpenAI] Request successful.');

        return res.json({
            ...response.data,
            provider: 'openai',
            fallback: false
        });

    } catch (error) {
        const apiError =
            error.response?.data?.error?.message ||
            error.response?.data?.message ||
            error.message ||
            'OpenAI request failed.';

        console.error(
            '[OpenAI AI ERROR]:',
            error.response?.data || error.message
        );

        return res.status(error.response?.status || 500).json({
            error: apiError,
            provider: 'openai',
            fallback: false
        });
    }
});

// ============================================================
// GEMINI CHAT ENDPOINT WITH GROQ FALLBACK
// EXISTING SERVER-KEY ENDPOINT PRESERVED
// ============================================================

app.post('/api/gemini-chat', async (req, res) => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    try {
        const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
        const GROQ_API_KEY = process.env.GROQ_API_KEY;

        const GEMINI_MODEL = (
            process.env.GEMINI_MODEL || 'gemini-3.8-flash'
        ).trim().replace(/^models\//, '');

        if (!GEMINI_API_KEY) {
            return res.status(500).json({
                error: 'GEMINI_API_KEY is not configured on server.',
                provider: 'gemini',
                fallback: false
            });
        }

        const { messages } = req.body || {};

        if (!Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({
                error: 'Messages are required.',
                provider: 'gemini'
            });
        }

        if (messages.length > 40) {
            return res.status(400).json({
                error: 'Too many messages. Maximum 40 messages allowed.',
                provider: 'gemini'
            });
        }

        const systemMessages = [];
        const input = [];

        for (const message of messages) {
            if (
                !message ||
                typeof message.content !== 'string' ||
                !['system', 'developer', 'user', 'assistant'].includes(message.role)
            ) {
                return res.status(400).json({
                    error: 'Invalid message format.',
                    provider: 'gemini'
                });
            }

            if (message.content.length > 30000) {
                return res.status(400).json({
                    error: 'A message is too large.',
                    provider: 'gemini'
                });
            }

            if (
                message.role === 'system' ||
                message.role === 'developer'
            ) {
                systemMessages.push(message.content);
                continue;
            }

            input.push({
                type: message.role === 'assistant' ? 'model_output' : 'user_input',
                content: [{
                    type: 'text',
                    text: message.content
                }]
            });
        }

        if (input.length === 0) {
            return res.status(400).json({
                error: 'At least one user or assistant message is required.',
                provider: 'gemini'
            });
        }

        const requestBody = {
            model: GEMINI_MODEL,
            input,
            store: false
        };

        if (systemMessages.length > 0) {
            requestBody.system_instruction = systemMessages.join('\n\n');
        }

        function extractGeminiText(data) {
            const responseSteps = Array.isArray(data.steps)
                ? data.steps
                : [];

            const answerFromSteps = responseSteps
                .filter(step => step.type === 'model_output')
                .flatMap(step =>
                    Array.isArray(step.content) ? step.content : []
                )
                .filter(part =>
                    part.type === 'text' &&
                    typeof part.text === 'string'
                )
                .map(part => part.text)
                .join('');

            return (
                (typeof data.output_text === 'string'
                    ? data.output_text
                    : '') || answerFromSteps
            );
        }

        let geminiResponse = null;
        let geminiError = null;

        const retryDelays = [2000, 4000, 8000];

        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
            try {
                console.log(
                    `[Gemini] Request attempt ${attempt + 1}/${retryDelays.length + 1}`
                );

                geminiResponse = await axios.post(
                    'https://generativelanguage.googleapis.com/v1beta/interactions',
                    requestBody,
                    {
                        headers: {
                            'Content-Type': 'application/json',
                            'x-goog-api-key': GEMINI_API_KEY
                        },
                        timeout: 120000
                    }
                );

                geminiError = null;
                break;

            } catch (error) {
                geminiError = error;

                const status = error.response?.status;

                const temporaryError =
                    !error.response ||
                    [408, 429, 500, 502, 503, 504].includes(status);

                console.error(
                    `[Gemini] Attempt ${attempt + 1} failed:`,
                    error.response?.data || error.message
                );

                if (
                    !temporaryError ||
                    attempt >= retryDelays.length
                ) {
                    break;
                }

                const delay = retryDelays[attempt];

                console.log(
                    `[Gemini] Retrying after ${delay / 1000} seconds...`
                );

                await sleep(delay);
            }
        }

        if (geminiResponse) {
            const answer = extractGeminiText(geminiResponse.data);

            if (!answer) {
                console.error(
                    'GEMINI EMPTY RESPONSE:',
                    geminiResponse.data
                );

                return res.status(502).json({
                    error: 'Gemini returned an empty response.',
                    provider: 'gemini',
                    fallback: false
                });
            }

            return res.json({
                id: geminiResponse.data.id || 'gemini-response',
                object: 'chat.completion',
                model: geminiResponse.data.model || GEMINI_MODEL,
                provider: 'gemini',
                fallback: false,
                choices: [{
                    index: 0,
                    message: {
                        role: 'assistant',
                        content: answer
                    },
                    finish_reason: 'stop'
                }],
                usage: {
                    prompt_tokens:
                        geminiResponse.data.usage?.total_input_tokens || 0,
                    completion_tokens:
                        geminiResponse.data.usage?.total_output_tokens || 0,
                    total_tokens:
                        geminiResponse.data.usage?.total_tokens || 0
                }
            });
        }

        console.error(
            '[Gemini] All retry attempts failed. Trying Groq fallback.'
        );

        if (!GROQ_API_KEY) {
            const status = geminiError?.response?.status || 503;

            return res.status(status).json({
                error:
                    geminiError?.response?.data?.error?.message ||
                    geminiError?.message ||
                    'Gemini is temporarily unavailable. Groq fallback is not configured.',
                provider: 'gemini',
                fallback: false
            });
        }

        try {
            console.log('[Groq] Starting automatic fallback.');

            const groqResponse = await axios.post(
                'https://api.groq.com/openai/v1/chat/completions',
                {
                    model: 'openai/gpt-oss-120b',
                    messages,
                    temperature: 0.7,
                    max_tokens: 8192
                },
                {
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${GROQ_API_KEY}`
                    },
                    timeout: 120000
                }
            );

            const groqAnswer =
                groqResponse.data?.choices?.[0]?.message?.content;

            if (!groqAnswer) {
                throw new Error('Groq returned an empty response.');
            }

            console.log('[Groq] Fallback successful.');

            return res.json({
                id: groqResponse.data.id || 'groq-fallback-response',
                object: 'chat.completion',
                model: groqResponse.data.model || 'openai/gpt-oss-120b',
                provider: 'groq',
                fallback: true,
                fallback_reason: 'Gemini temporarily unavailable.',
                choices: [{
                    index: 0,
                    message: {
                        role: 'assistant',
                        content: groqAnswer
                    },
                    finish_reason: 'stop'
                }],
                usage: groqResponse.data.usage || {}
            });

        } catch (groqError) {
            console.error(
                '[Groq Fallback ERROR]:',
                groqError.response?.data || groqError.message
            );

            return res.status(502).json({
                error: 'Gemini is unavailable and Groq fallback also failed.',
                gemini_error:
                    geminiError?.response?.data?.error?.message ||
                    geminiError?.message ||
                    'Gemini request failed.',
                groq_error:
                    groqError.response?.data?.error?.message ||
                    groqError.message ||
                    'Groq request failed.',
                provider: 'gemini',
                fallback: false
            });
        }

    } catch (error) {
        console.error(
            'GEMINI AI ERROR:',
            error.response?.data || error.message
        );

        return res.status(error.response?.status || 500).json({
            error:
                error.response?.data?.error?.message ||
                error.response?.data?.message ||
                error.message ||
                'Gemini AI request failed.',
            provider: 'gemini',
            fallback: false
        });
    }
});

// ============================================================
// MULTI-PROVIDER BYOK SYSTEM
// ============================================================

const BYOK_PROVIDERS = {
    openai: {
        label: 'OpenAI',
        endpoint: 'https://api.openai.com/v1/chat/completions',
        models: [
            'gpt-6-luna',
            'gpt-5.4-mini',
            'gpt-4.1-mini'
        ],
        defaultModel: 'gpt-5.4-mini'
    },

    groq: {
        label: 'Groq',
        endpoint: 'https://api.groq.com/openai/v1/chat/completions',
        models: [
            'openai/gpt-oss-120b',
            'openai/gpt-oss-20b',
            'llama-3.3-70b-versatile'
        ],
        defaultModel: 'openai/gpt-oss-120b'
    },

    gemini: {
        label: 'Google Gemini',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/',
        models: [
            'gemini-2.5-flash',
            'gemini-2.5-pro'
        ],
        defaultModel: 'gemini-2.5-flash'
    },

    deepseek: {
        label: 'DeepSeek',
        endpoint: 'https://api.deepseek.com/chat/completions',
        models: [
            'deepseek-flash',
            'deepseek-v4-pro'
        ],
        defaultModel: 'deepseek-flash'
    }
};

function byokValidateKey(apiKey) {
    if (
        typeof apiKey !== 'string' ||
        !apiKey.trim() ||
        apiKey.length > 512 ||
        /[\r\n]/.test(apiKey)
    ) {
        throw new Error('A valid API key is required.');
    }

    return apiKey.trim();
}

function byokNormalizeMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error('Messages are required.');
    }

    if (messages.length > 40) {
        throw new Error('Maximum 40 messages are allowed.');
    }

    return messages.map(message => {
        if (
            !message ||
            typeof message.content !== 'string' ||
            !['system', 'developer', 'user', 'assistant'].includes(message.role)
        ) {
            throw new Error('Invalid message format.');
        }

        if (message.content.length > 30000) {
            throw new Error('A message is too large.');
        }

        return {
            role: message.role,
            content: message.content
        };
    });
}

function byokBuildGeminiBody(messages, maxTokens, temperature) {
    const systemMessages = [];
    const contents = [];

    for (const message of messages) {
        if (
            message.role === 'system' ||
            message.role === 'developer'
        ) {
            systemMessages.push(message.content);
            continue;
        }

        contents.push({
            role: message.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: message.content }]
        });
    }

    const body = {
        contents,
        generationConfig: {
            maxOutputTokens: maxTokens || 4096,
            temperature: temperature ?? 0.7
        }
    };

    if (systemMessages.length) {
        body.systemInstruction = {
            parts: [{ text: systemMessages.join('\n\n') }]
        };
    }

    return body;
}

async function byokCallProvider(providerKey, apiKey, model, messages, options = {}) {
    const provider = BYOK_PROVIDERS[providerKey];

    if (!provider) {
        throw new Error('Unsupported AI provider.');
    }

    const key = byokValidateKey(apiKey);
    const selectedModel = String(model || provider.defaultModel).trim();

    if (
        !selectedModel ||
        selectedModel.length > 150 ||
        !/^[a-zA-Z0-9._:/-]+$/.test(selectedModel)
    ) {
        throw new Error('Invalid model name.');
    }

    const maxTokens = Math.min(
        Math.max(Number(options.maxTokens) || 4096, 1),
        16384
    );

    const temperature =
        typeof options.temperature === 'number'
            ? Math.max(0, Math.min(2, options.temperature))
            : 0.7;

    let url;
    let body;
    let headers;

    if (providerKey === 'gemini') {
        url = `${provider.endpoint}${encodeURIComponent(selectedModel)}:generateContent`;

        body = byokBuildGeminiBody(
            messages,
            maxTokens,
            temperature
        );

        headers = {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
        };

    } else {
        url = provider.endpoint;

        body = {
            model: selectedModel,
            messages,
            max_tokens: maxTokens,
            temperature
        };

        if (providerKey === 'openai') {
            delete body.max_tokens;
            body.max_completion_tokens = maxTokens;
        }

        if (providerKey === 'deepseek') {
            body.stream = false;
        }

        headers = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`
        };
    }

    const response = await axios.post(
        url,
        body,
        {
            headers,
            timeout: 120000
        }
    );

    let content = '';
    let usage = response.data?.usage || null;

    if (providerKey === 'gemini') {
        content = response.data?.candidates?.[0]?.content?.parts
            ?.map(part => part.text || '')
            .join('') || '';

        usage = response.data?.usageMetadata || null;
    } else {
        content =
            response.data?.choices?.[0]?.message?.content || '';
    }

    if (typeof content !== 'string' || !content.trim()) {
        throw new Error(`${provider.label} returned an empty response.`);
    }

    return {
        content,
        provider: providerKey,
        model: response.data?.model ||
            response.data?.modelVersion ||
            selectedModel,
        usage
    };
}

function byokGetError(error, providerKey) {
    const status = error.response?.status || error.status || 502;

    const provider = BYOK_PROVIDERS[providerKey];
    const label = provider?.label || providerKey;

    const original =
        error.response?.data?.error?.message ||
        error.response?.data?.error?.status ||
        error.response?.data?.message ||
        error.message ||
        'AI request failed.';

    let message = String(original);

    if (status === 401) {
        message = `Invalid ${label} API key. Please check your key.`;
    } else if (status === 403) {
        message = `${label} access forbidden. Check API permissions and billing.`;
    } else if (status === 404) {
        message = `Model or endpoint not found for ${label}. Check your model name.`;
    } else if (status === 429) {
        message = `${label} rate limit or quota exceeded. Check your API usage and billing.`;
    } else if ([500, 502, 503, 504].includes(status)) {
        message = `${label} is temporarily unavailable. Please try again later.`;
    } else if (status === 408) {
        message = `${label} request timed out.`;
    }

    return { status, message };
}

// ============================================================
// BYOK CHAT ENDPOINT
// ============================================================

app.post('/api/ai/providers/:provider/chat', async (req, res) => {
    const providerKey = String(req.params.provider || '').toLowerCase();

    try {
        if (!BYOK_PROVIDERS[providerKey]) {
            return res.status(400).json({
                success: false,
                error: 'Unsupported AI provider.',
                provider: providerKey
            });
        }

        const {
            apiKey,
            model,
            messages,
            temperature,
            maxTokens
        } = req.body || {};

        const normalized = byokNormalizeMessages(messages);

        const result = await byokCallProvider(
            providerKey,
            apiKey,
            model,
            normalized,
            { temperature, maxTokens }
        );

        return res.json({
            success: true,
            provider: result.provider,
            model: result.model,
            content: result.content,
            usage: result.usage,
            fallback: false,
            billing: 'user_api_key'
        });

    } catch (error) {
        const result = byokGetError(error, providerKey);

        console.error('[BYOK CHAT ERROR]', {
            provider: providerKey,
            status: result.status,
            message: result.message.slice(0, 500)
        });

        return res.status(result.status).json({
            success: false,
            error: result.message,
            provider: providerKey,
            fallback: false,
            billing: 'user_api_key'
        });
    }
});

// ============================================================
// BYOK API KEY + MODEL TEST ENDPOINT
// ============================================================

app.post('/api/ai/providers/:provider/test', async (req, res) => {
    const providerKey = String(req.params.provider || '').toLowerCase();

    try {
        if (!BYOK_PROVIDERS[providerKey]) {
            return res.status(400).json({
                success: false,
                error: 'Unsupported AI provider.'
            });
        }

        const { apiKey, model } = req.body || {};
        const provider = BYOK_PROVIDERS[providerKey];

        const result = await byokCallProvider(
            providerKey,
            apiKey,
            model || provider.defaultModel,
            [{
                role: 'user',
                content: 'Reply with exactly: OK'
            }],
            {
                temperature: 0,
                maxTokens: 16
            }
        );

        return res.json({
            success: true,
            message: 'API connection successful.',
            provider: providerKey,
            model: result.model
        });

    } catch (error) {
        const result = byokGetError(error, providerKey);

        console.error('[BYOK TEST ERROR]', {
            provider: providerKey,
            status: result.status,
            message: result.message.slice(0, 500)
        });

        return res.status(result.status).json({
            success: false,
            error: result.message,
            provider: providerKey
        });
    }
});

// ============================================================
// LIVE PROVIDER MODELS API
// GET /api/ai/providers/:provider/models
// API KEY IS SENT IN REQUEST BODY
// ============================================================

app.post('/api/ai/providers/:provider/models', async (req, res) => {
    const providerKey = String(req.params.provider || '').toLowerCase();

    try {
        if (!BYOK_PROVIDERS[providerKey]) {
            return res.status(400).json({
                success: false,
                error: 'Unsupported AI provider.'
            });
        }

        const apiKey = byokValidateKey(req.body?.apiKey);

        let models = [];

        if (providerKey === 'openai') {
            const response = await axios.get(
                'https://api.openai.com/v1/models',
                {
                    headers: {
                        Authorization: `Bearer ${apiKey}`
                    },
                    timeout: 30000
                }
            );

            models = (response.data?.data || [])
                .filter(item => item.id)
                .map(item => ({
                    id: item.id,
                    name: item.id
                }))
                .sort((a, b) => a.id.localeCompare(b.id));

        } else if (providerKey === 'groq') {
            const response = await axios.get(
                'https://api.groq.com/openai/v1/models',
                {
                    headers: {
                        Authorization: `Bearer ${apiKey}`
                    },
                    timeout: 30000
                }
            );

            models = (response.data?.data || [])
                .filter(item => item.id)
                .map(item => ({
                    id: item.id,
                    name: item.id
                }))
                .sort((a, b) => a.id.localeCompare(b.id));

        } else if (providerKey === 'gemini') {
            const response = await axios.get(
                'https://generativelanguage.googleapis.com/v1beta/models',
                {
                    headers: {
                        'x-goog-api-key': apiKey
                    },
                    params: {
                        pageSize: 1000
                    },
                    timeout: 30000
                }
            );

            models = (response.data?.models || [])
                .filter(item =>
                    item.name &&
                    (
                        !item.supportedGenerationMethods ||
                        item.supportedGenerationMethods.includes('generateContent')
                    )
                )
                .map(item => ({
                    id: item.name.replace(/^models\//, ''),
                    name: item.displayName || item.name,
                    description: item.description || ''
                }))
                .sort((a, b) => a.id.localeCompare(b.id));

        } else if (providerKey === 'deepseek') {
            const response = await axios.get(
                'https://api.deepseek.com/models',
                {
                    headers: {
                        Authorization: `Bearer ${apiKey}`
                    },
                    timeout: 30000
                }
            );

            models = (response.data?.data || [])
                .filter(item => item.id)
                .map(item => ({
                    id: item.id,
                    name: item.id
                }))
                .sort((a, b) => a.id.localeCompare(b.id));
        }

        return res.json({
            success: true,
            provider: providerKey,
            count: models.length,
            models
        });

    } catch (error) {
        const result = byokGetError(error, providerKey);

        console.error('[LIVE MODELS ERROR]', {
            provider: providerKey,
            status: result.status,
            message: result.message.slice(0, 500)
        });

        return res.status(result.status).json({
            success: false,
            provider: providerKey,
            error: result.message,
            models: []
        });
    }
});

// ============================================================
// PROVIDER + MODEL LIST
// GET /api/ai/providers
// ============================================================

app.get('/api/ai/providers', (req, res) => {
    const providers = Object.entries(BYOK_PROVIDERS).map(([id, provider]) => ({
        id,
        label: provider.label,
        models: provider.models,
        defaultModel: provider.defaultModel
    }));

    return res.json({
        success: true,
        providers
    });
});

// ============================================================
// AI CODING AGENT
// ============================================================

const AGENT_MAX_STEPS = 5;
const AGENT_MAX_FILES = 200;
const AGENT_MAX_FILE_SIZE = 2 * 1024 * 1024;
const AGENT_MAX_TOTAL_SIZE = 10 * 1024 * 1024;

// ------------------------------------------------------------
// SAFE FILE PATH
// ------------------------------------------------------------

function agentSafePath(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error('Invalid file path.');
    }

    let normalized = filePath
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .trim();

    if (
        normalized.includes('\0') ||
        normalized.split('/').some(part => part === '..') ||
        normalized.startsWith('../')
    ) {
        throw new Error('Unsafe file path rejected.');
    }

    normalized = normalized.replace(/\/+/g, '/');

    if (!normalized || normalized === '.') {
        throw new Error('Invalid file path.');
    }

    return normalized;
}

// ------------------------------------------------------------
// NORMALIZE PROJECT FILES
// ------------------------------------------------------------

function agentPrepareFiles(inputFiles) {
    const result = {};

    if (!inputFiles) {
        return result;
    }

    if (Array.isArray(inputFiles)) {
        for (const file of inputFiles) {
            if (!file || typeof file !== 'object') continue;

            const filePath = agentSafePath(
                file.path || file.name || file.filename
            );

            const content =
                typeof file.content === 'string'
                    ? file.content
                    : '';

            result[filePath] = content;
        }
    } else if (typeof inputFiles === 'object') {
        for (const [filePath, content] of Object.entries(inputFiles)) {
            const safePath = agentSafePath(filePath);

            if (typeof content === 'string') {
                result[safePath] = content;
            } else if (
                content &&
                typeof content === 'object' &&
                typeof content.content === 'string'
            ) {
                result[safePath] = content.content;
            }
        }
    } else {
        throw new Error('Project files must be an object or array.');
    }

    const entries = Object.entries(result);

    if (entries.length > AGENT_MAX_FILES) {
        throw new Error(
            `Maximum ${AGENT_MAX_FILES} project files are allowed.`
        );
    }

    let totalSize = 0;

    for (const [filePath, content] of entries) {
        const size = Buffer.byteLength(content, 'utf8');

        if (size > AGENT_MAX_FILE_SIZE) {
            throw new Error(
                `File is too large: ${filePath}`
            );
        }

        totalSize += size;
    }

    if (totalSize > AGENT_MAX_TOTAL_SIZE) {
        throw new Error('Total project file size is too large.');
    }

    return result;
}

// ------------------------------------------------------------
// CONVERT FLAT FILES TO NESTED OBJECT
// ------------------------------------------------------------

function agentNestedFiles(files) {
    const output = {};

    for (const [filePath, content] of Object.entries(files || {})) {
        const safePath = agentSafePath(filePath);
        const parts = safePath.split('/');

        let current = output;

        for (let i = 0; i < parts.length - 1; i++) {
            if (
                !current[parts[i]] ||
                typeof current[parts[i]] !== 'object'
            ) {
                current[parts[i]] = {};
            }

            current = current[parts[i]];
        }

        current[parts[parts.length - 1]] = content;
    }

    return output;
}

// ------------------------------------------------------------
// PARSE AI JSON RESPONSE
// ------------------------------------------------------------

function agentParseJSON(content) {
    if (typeof content !== 'string') {
        throw new Error('AI returned an empty response.');
    }

    let cleaned = content.trim();

    cleaned = cleaned
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    try {
        return JSON.parse(cleaned);
    } catch (error) {
        const firstBrace = cleaned.indexOf('{');
        const lastBrace = cleaned.lastIndexOf('}');

        if (firstBrace !== -1 && lastBrace > firstBrace) {
            return JSON.parse(
                cleaned.substring(firstBrace, lastBrace + 1)
            );
        }

        throw new Error(
            'AI response JSON format mein nahi hai.'
        );
    }
}

// ------------------------------------------------------------
// VALIDATE USER API KEY
// ------------------------------------------------------------

function agentValidateApiKey(provider, apiKey) {
    const allowedProviders = [
        'openai',
        'groq',
        'gemini',
        'deepseek'
    ];

    if (!allowedProviders.includes(provider)) {
        throw new Error('Unsupported AI provider.');
    }

    if (
        typeof apiKey !== 'string' ||
        apiKey.trim().length < 10 ||
        apiKey.length > 500
    ) {
        throw new Error('Valid API key required.');
    }

    return true;
}

// ------------------------------------------------------------
// CALL SELECTED AI PROVIDER
// ------------------------------------------------------------

async function agentCallProvider(
    provider,
    apiKey,
    model,
    messages
) {
    agentValidateApiKey(provider, apiKey);

    if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error('AI messages are required.');
    }

    const timeout = 120000;

    try {
        // OPENAI
        if (provider === 'openai') {
            const response = await axios.post(
                'https://api.openai.com/v1/chat/completions',
                {
                    model: model || 'gpt-4.1-mini',
                    messages,
                    temperature: 0.2
                },
                {
                    timeout,
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            return response.data?.choices?.[0]?.message?.content || '';
        }

        // GROQ
        if (provider === 'groq') {
            const response = await axios.post(
                'https://api.groq.com/openai/v1/chat/completions',
                {
                    model: model || 'openai/gpt-oss-20b',
                    messages,
                    temperature: 0.2
                },
                {
                    timeout,
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            return response.data?.choices?.[0]?.message?.content || '';
        }

        // DEEPSEEK
        if (provider === 'deepseek') {
            const response = await axios.post(
                'https://api.deepseek.com/chat/completions',
                {
                    model: model || 'deepseek-chat',
                    messages,
                    temperature: 0.2
                },
                {
                    timeout,
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            return response.data?.choices?.[0]?.message?.content || '';
        }

        // GEMINI
        if (provider === 'gemini') {
            const selectedModel = (
                model || 'gemini-2.5-flash'
            ).replace(/^models\//, '');

            const systemMessages = messages
                .filter(message => message.role === 'system')
                .map(message => message.content)
                .join('\n\n');

            const contents = messages
                .filter(message =>
                    message.role !== 'system'
                )
                .map(message => ({
                    role:
                        message.role === 'assistant'
                            ? 'model'
                            : 'user',
                    parts: [
                        {
                            text: String(message.content || '')
                        }
                    ]
                }));

            const response = await axios.post(
                `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(selectedModel)}:generateContent`,
                {
                    systemInstruction: systemMessages
                        ? {
                            parts: [{ text: systemMessages }]
                        }
                        : undefined,
                    contents,
                    generationConfig: {
                        temperature: 0.2,
                        responseMimeType: 'application/json'
                    }
                },
                {
                    timeout,
                    headers: {
                        'x-goog-api-key': apiKey,
                        'Content-Type': 'application/json'
                    }
                }
            );

            return (
                response.data?.candidates?.[0]
                    ?.content?.parts
                    ?.map(part => part.text || '')
                    .join('') || ''
            );
        }

        throw new Error('Unsupported AI provider.');

    } catch (error) {
        const providerMessage =
            error.response?.data?.error?.message ||
            error.response?.data?.error ||
            error.response?.data?.message ||
            error.message;

        throw new Error(
            `${provider.toUpperCase()} API Error: ${String(providerMessage).slice(0, 1000)}`
        );
    }
}

// ------------------------------------------------------------
// EXECUTE AI FILE ACTIONS
// ------------------------------------------------------------

function agentExecuteActions(files, actions) {
    const changedFiles = [];
    const deletedFiles = [];
    const results = [];

    if (!Array.isArray(actions)) {
        throw new Error('AI actions must be an array.');
    }

    if (actions.length > AGENT_MAX_STEPS) {
        throw new Error(
            `AI can perform maximum ${AGENT_MAX_STEPS} actions per request.`
        );
    }

    for (const action of actions) {
        if (!action || typeof action !== 'object') {
            continue;
        }

        const type = String(
            action.type || action.action || ''
        ).toLowerCase();

        // LIST FILES
        if (type === 'list' || type === 'list_files') {
            results.push({
                action: type,
                files: Object.keys(files)
            });

            continue;
        }

        // READ FILE
        if (type === 'read' || type === 'read_file') {
            const filePath = agentSafePath(
                action.path || action.file
            );

            if (!Object.prototype.hasOwnProperty.call(files, filePath)) {
                results.push({
                    action: type,
                    path: filePath,
                    error: 'File not found.'
                });

                continue;
            }

            results.push({
                action: type,
                path: filePath,
                content: files[filePath]
            });

            continue;
        }

        // SEARCH PROJECT
        if (type === 'search' || type === 'search_files') {
            const query = String(
                action.query || action.search || ''
            );

            if (!query) {
                results.push({
                    action: type,
                    error: 'Search query required.'
                });

                continue;
            }

            const matches = [];

            for (const [filePath, content] of Object.entries(files)) {
                const lines = content.split('\n');

                lines.forEach((line, index) => {
                    if (
                        line.toLowerCase().includes(query.toLowerCase())
                    ) {
                        matches.push({
                            path: filePath,
                            line: index + 1,
                            content: line.trim().slice(0, 500)
                        });
                    }
                });

                if (matches.length >= 100) break;
            }

            results.push({
                action: type,
                query,
                matches
            });

            continue;
        }

        // CREATE OR UPDATE FILE
        if (
            type === 'write' ||
            type === 'write_file' ||
            type === 'create_file' ||
            type === 'update_file'
        ) {
            const filePath = agentSafePath(
                action.path || action.file
            );

            if (typeof action.content !== 'string') {
                results.push({
                    action: type,
                    path: filePath,
                    error: 'File content must be a string.'
                });

                continue;
            }

            const newSize = Buffer.byteLength(
                action.content,
                'utf8'
            );

            if (newSize > AGENT_MAX_FILE_SIZE) {
                throw new Error(
                    `Generated file is too large: ${filePath}`
                );
            }

            const isNew = !Object.prototype.hasOwnProperty.call(
                files,
                filePath
            );

            files[filePath] = action.content;

            if (!changedFiles.includes(filePath)) {
                changedFiles.push(filePath);
            }

            results.push({
                action: type,
                path: filePath,
                status: isNew ? 'created' : 'updated'
            });

            continue;
        }

        // DELETE FILE
        if (type === 'delete' || type === 'delete_file') {
            const filePath = agentSafePath(
                action.path || action.file
            );

            if (
                Object.prototype.hasOwnProperty.call(files, filePath)
            ) {
                delete files[filePath];

                deletedFiles.push(filePath);

                results.push({
                    action: type,
                    path: filePath,
                    status: 'deleted'
                });
            } else {
                results.push({
                    action: type,
                    path: filePath,
                    error: 'File not found.'
                });
            }

            continue;
        }

        results.push({
            action: type || 'unknown',
            error: 'Unsupported action.'
        });
    }

    const totalSize = Object.values(files).reduce(
        (total, content) =>
            total + Buffer.byteLength(content, 'utf8'),
        0
    );

    if (Object.keys(files).length > AGENT_MAX_FILES) {
        throw new Error('Maximum project file count exceeded.');
    }

    if (totalSize > AGENT_MAX_TOTAL_SIZE) {
        throw new Error('Total project size limit exceeded.');
    }

    return {
        files,
        nestedFiles: agentNestedFiles(files),
        changedFiles,
        deletedFiles,
        results
    };
}

// ------------------------------------------------------------
// AI CODING AGENT ENDPOINT
// ------------------------------------------------------------

app.post('/api/ai-agent', async (req, res) => {
    try {
        const {
            provider,
            apiKey,
            model,
            prompt,
            message,
            files: inputFiles,
            history
        } = req.body || {};

        // Validate provider and user's own API key
        agentValidateApiKey(provider, apiKey);

        const userPrompt = String(
            prompt || message || ''
        ).trim();

        if (!userPrompt) {
            return res.status(400).json({
                success: false,
                error: 'Please enter your coding instruction.'
            });
        }

        if (userPrompt.length > 30000) {
            return res.status(400).json({
                success: false,
                error: 'Prompt is too long.'
            });
        }

        // Prepare project files
        const projectFiles = agentPrepareFiles(inputFiles);

        // Limit conversation history
        const safeHistory = Array.isArray(history)
            ? history
                .filter(item =>
                    item &&
                    ['user', 'assistant'].includes(item.role) &&
                    typeof item.content === 'string'
                )
                .slice(-10)
                .map(item => ({
                    role: item.role,
                    content: item.content.slice(0, 12000)
                }))
            : [];

        const systemPrompt = `
You are an expert AI Coding Agent working inside Web App Studio.

YOUR MAIN JOB:
Understand the user's instruction, inspect the provided project files,
and make the requested code changes.

IMPORTANT RULES:

1. Preserve existing code and project structure.
2. Do not delete existing code unless the user explicitly asks.
3. Do not rewrite an entire file when a small change is enough.
4. Do not remove existing features, buttons, functions, styles,
   event listeners, integrations, or working logic.
5. Keep existing IDs, class names, variable names, and function names
   unless changing them is necessary for the requested task.
6. When updating a file, return its complete updated content.
7. Never use placeholder comments instead of actual implementation.
8. Do not claim that a change was made unless you provide the
   corresponding write action.
9. If the user asks a question without requesting a code change,
   explain the answer and do not modify files.
10. If required information is missing, ask a clear question instead
    of inventing project requirements.
11. Do not create unnecessary files.
12. Do not delete files unless the user clearly requested deletion.

AVAILABLE ACTIONS:

- list: List project files.
- read: Read a project file.
- search: Search text inside project files.
- write: Create or update a project file.
- delete: Delete a file only when explicitly requested.

RESPONSE FORMAT:

Return ONLY valid JSON. Do not use Markdown code fences.

Use this structure:

{
  "message": "Explain what you did or answer the user.",
  "actions": [
    {
      "type": "read",
      "path": "index.html"
    },
    {
      "type": "write",
      "path": "index.html",
      "content": "Complete updated file content"
    }
  ]
}

If no file changes are required, return an empty actions array.

Maximum ${AGENT_MAX_STEPS} actions in one response.

The project files supplied by the user are the source of truth.
Do not assume files or code exist unless they are provided.
`;

        const fileContext = JSON.stringify(
            projectFiles,
            null,
            2
        );

        const messages = [
            {
                role: 'system',
                content: systemPrompt
            },
            ...safeHistory,
            {
                role: 'user',
                content:
                    `PROJECT FILES:\n${fileContext}\n\n` +
                    `USER INSTRUCTION:\n${userPrompt}`
            }
        ];

        // Call only the provider and API key selected by the user
        const aiResponse = await agentCallProvider(
            provider,
            apiKey,
            model,
            messages
        );

        const parsed = agentParseJSON(aiResponse);

        const agentMessage =
            typeof parsed.message === 'string'
                ? parsed.message
                : 'AI Coding Agent completed the request.';

        const actions = Array.isArray(parsed.actions)
            ? parsed.actions
            : [];

        // Apply the requested file actions
        const execution = agentExecuteActions(
            projectFiles,
            actions
        );

        return res.json({
            success: true,
            provider,
            model: model || null,
            message: agentMessage,
            files: execution.files,
            nestedFiles: execution.nestedFiles,
            changedFiles: execution.changedFiles,
            deletedFiles: execution.deletedFiles,
            results: execution.results
        });

    } catch (error) {
        console.error(
            'AI Coding Agent Error:',
            error.message
        );

        return res.status(500).json({
            success: false,
            error: error.message || 'AI Coding Agent request failed.'
        });
    }
});

// ============================================================
// FINAL EXPORT
// ============================================================

module.exports = app;