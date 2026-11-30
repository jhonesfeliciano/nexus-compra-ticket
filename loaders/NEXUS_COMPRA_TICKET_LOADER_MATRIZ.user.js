// ==UserScript==
// @name         NEXUS Compra & Ticket Loader - MATRIZ
// @namespace    nexus-compra-ticket-github
// @version      1.1.0
// @description  Loader universal da Matriz para Compra & Ticket: identifica TERESINA/PALMAS pela solicitação e carrega o release correto; só ativa na grade de Cobranças.
// @author       LM Confecções
// @match        https://sistema.romancemoda.com.br/apex/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @connect      raw.githubusercontent.com
// @connect      acompanhamentos-reta-final-default-rtdb.firebaseio.com
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';
    const CONFIG = {
        repo: 'jhonesfeliciano/nexus-compra-ticket', branch: 'main',
        firebaseBase: 'https://acompanhamentos-reta-final-default-rtdb.firebaseio.com',
        integrationPath: 'Ciclo-semanas-integracao',
        mainDataPath: 'Ciclo-semanas-setores',
        timeoutMs: 30000, waitTargetMs: 120000, minCodeBytes: 4000,
        chooserId: 'nexus-compra-ticket-matriz-chooser',
        styleId: 'nexus-compra-ticket-matriz-style',
        lastChannelKey: 'nexusCompraTicketMatrizLastChannel',
        channels: {
            teresina: { label:'TERESINA', cacheKey:'nexusCompraTicketMatrizCache_teresina' },
            palmas: { label:'PALMAS', cacheKey:'nexusCompraTicketMatrizCache_palmas' }
        }
    };
    let channelLoaded = '';


    function normalizeHeader(value) {
        return String(value || '')
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/\s+/g, ' ').trim().toUpperCase();
    }

    function headerTokens(cell) {
        return String(cell?.getAttribute('headers') || '')
            .split(/\s+/).map(normalizeHeader).filter(Boolean);
    }

    function cellByHeader(row, aliases) {
        const wanted = aliases.map(normalizeHeader);
        return [...row.querySelectorAll('td')].find(td => {
            const tokens = headerTokens(td);
            return tokens.some(token => wanted.includes(token));
        }) || null;
    }

    function findReportTable() {
        const aliases = {
            week: ['SEMANA'],
            region: ['REGIAO', 'REGIÃO'],
            total: ['TOTALGERAL'],
            ticket: ['C5407196655334160411']
        };
        const tables = [...document.querySelectorAll('table')];
        const exact = tables.find(table => {
            const rows = [...table.querySelectorAll('tbody tr')];
            return rows.some(tr =>
                cellByHeader(tr, aliases.week) &&
                cellByHeader(tr, aliases.region) &&
                cellByHeader(tr, aliases.total) &&
                cellByHeader(tr, aliases.ticket)
            );
        });
        if (exact) return exact;
        return tables.find(table => {
            const headers = [...table.querySelectorAll('thead th')]
                .map(th => normalizeHeader(th.innerText || th.textContent));
            return headers.some(h => h === 'SEMANA') &&
                headers.some(h => h === 'REGIAO') &&
                headers.some(h => h === 'TOTAL') &&
                headers.some(h => h.includes('TICKET MEDIO'));
        }) || null;
    }

    function isTargetReportPage() {
        return Boolean(findReportTable());
    }


    registerMenus();
    waitForTargetPage(CONFIG.waitTargetMs).then(found => {
        if (!found) { console.info('[NEXUS Compra & Ticket/MATRIZ] Grade de Cobranças não detectada; loader inativo.'); return; }
        return bootstrap();
    }).catch(error => { console.error(error); if (isTargetReportPage()) showChooser(error.message || String(error), 'error'); });

    function waitForTargetPage(timeoutMs) {
        if (isTargetReportPage()) return Promise.resolve(true);
        return new Promise(resolve => {
            const started = Date.now();
            const timer = setInterval(() => {
                if (isTargetReportPage()) { clearInterval(timer); resolve(true); }
                else if (Date.now() - started >= timeoutMs) { clearInterval(timer); resolve(false); }
            }, 700);
        });
    }

    async function bootstrap() {
        const detection = await detectPendingRequestChannel();
        if (detection.channel) return loadChannel(detection.channel, 'solicitação Compra/Ticket pendente');
        const msg = detection.ambiguous
            ? `A solicitação para “${detection.request?.profile || 'distribuidor'}” pode pertencer a mais de um perfil. Escolha TERESINA ou PALMAS.`
            : 'Nenhuma solicitação Compra/Ticket pendente foi identificada. Escolha qual perfil a Matriz deve operar.';
        showChooser(msg, detection.ambiguous ? 'warning' : 'info');
    }

    async function detectPendingRequestChannel() {
        const [requestsRaw, terRaw, palRaw] = await Promise.all([
            firebaseGet(`${CONFIG.integrationPath}/requests`),
            firebaseGet(`${CONFIG.mainDataPath}/teresina/profiles`),
            firebaseGet(`${CONFIG.mainDataPath}/palmas/profiles`)
        ]);
        const names = { teresina: extractProfileNames(terRaw), palmas: extractProfileNames(palRaw) };
        const requests = flattenRequests(requestsRaw)
            .filter(r => r?.status === 'pending' && r?.type === 'purchaseMetrics' && r?.profile)
            .sort((a,b) => Number(b.requestedAt || 0) - Number(a.requestedAt || 0));
        if (!requests.length) return { channel:'', request:null, ambiguous:false };
        for (const request of requests) {
            const explicit = normalizeChannel(request.ecosystemKey || request.workspaceKey || request.dataKey || '');
            if (explicit) return { channel:explicit, request, ambiguous:false };
            const target = normalizeName(request.profile);
            const matches = Object.entries(names).filter(([, arr]) => arr.some(n => normalizeName(n) === target)).map(([k]) => k);
            if (matches.length === 1) return { channel:matches[0], request, ambiguous:false };
            if (matches.length > 1) return { channel:'', request, ambiguous:true };
        }
        return { channel:'', request:requests[0], ambiguous:false };
    }

    function extractProfileNames(raw) {
        const vals = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : []);
        return [...new Set(vals.map(item => typeof item === 'string' || typeof item === 'number' ? String(item).trim() : String(item?.name || item?.nome || item?.profile || item?.value || '').trim()).filter(Boolean))];
    }
    function flattenRequests(raw) {
        if (!raw || typeof raw !== 'object') return [];
        const out=[]; const walk=(node,key='')=>{
            if (!node || typeof node !== 'object') return;
            if ('requestId' in node || 'profile' in node || 'status' in node) { out.push({key,...node}); return; }
            Object.entries(node).forEach(([k,v]) => walk(v, key ? `${key}/${k}` : k));
        }; walk(raw); return out;
    }
    function normalizeName(v) { return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim(); }
    function normalizeChannel(v) {
        const n = normalizeName(v).replace(/\s+/g,'');
        if (n.includes('teresina')) return 'teresina';
        if (n.includes('palmas')) return 'palmas';
        return '';
    }

    async function loadChannel(channel, reason) {
        channel = normalizeChannel(channel);
        if (!channel || !CONFIG.channels[channel] || channelLoaded) return;
        removeChooser(); channelLoaded = channel; GM_setValue(CONFIG.lastChannelKey, channel);
        const cfg = CONFIG.channels[channel]; const cache = GM_getValue(cfg.cacheKey, null);
        try {
            const base = `https://raw.githubusercontent.com/${CONFIG.repo}/${CONFIG.branch}`;
            const manifest = await requestJson(`${base}/manifest.json?ts=${Date.now()}`);
            const release = manifest?.channels?.[channel];
            if (!release?.version || !release?.path) throw new Error(`Canal ${channel} ausente no manifest.json.`);
            const code = await requestText(`${base}/${String(release.path).replace(/^\/+/, '')}?ts=${Date.now()}`);
            validateCode(code);
            if (release.sha256) { const actual = await sha256(code); if (actual && actual !== String(release.sha256).toLowerCase()) throw new Error('SHA-256 diferente do manifest.json.'); }
            executeCode(code, `nexus-compra-ticket-${channel}-${release.version}-matriz.js`);
            GM_setValue(cfg.cacheKey, {version:release.version,path:release.path,sha256:release.sha256||'',code,savedAt:Date.now()});
            console.info(`[NEXUS Compra & Ticket/MATRIZ] ${cfg.label} ${release.version} carregado (${reason}).`);
        } catch (err) {
            console.warn(`[NEXUS Compra & Ticket/MATRIZ] Falha remota em ${cfg.label}; tentando cache.`, err);
            if (cache?.code) { try { validateCode(cache.code); executeCode(cache.code, `nexus-compra-ticket-${channel}-cache-matriz.js`); return; } catch(e){console.error(e);} }
            channelLoaded=''; showChooser(`Falha ao carregar ${cfg.label}: ${err.message || err}`, 'error');
        }
    }

    function showChooser(message, kind='info') {
        if (!isTargetReportPage()) return;
        removeChooser(); ensureStyle();
        const last = normalizeChannel(GM_getValue(CONFIG.lastChannelKey,''));
        const svg = paths => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
        const icons = {
            info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>'),
            warning: svg('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>'),
            error: svg('<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>')
        };
        const safeKind = icons[kind] ? kind : 'info';
        const option = (channel, initials) => {
            const isLast = last === channel;
            return `
                <label class="nctm-opt">
                    <input type="radio" name="nctm-channel" value="${channel}" ${isLast ? 'checked' : ''}>
                    <span class="nctm-opt-box">
                        <span class="nctm-opt-ico">${initials}</span>
                        <span class="nctm-opt-txt">
                            <strong>${escapeHtml(CONFIG.channels[channel].label)}</strong>
                            <small>${isLast ? 'Último usado' : 'Disponível'}</small>
                        </span>
                        <span class="nctm-check" aria-hidden="true">${svg('<path d="m5 12 5 5L20 7"/>')}</span>
                    </span>
                </label>`;
        };

        const box = document.createElement('section');
        box.id = CONFIG.chooserId;
        box.innerHTML = `
            <div class="nctm-card">
                <div class="nctm-head">
                    <div class="nctm-brand">
                        <div class="nctm-logo">${svg('<path d="M6 7h12l1 13H5L6 7Z"/><path d="M9 7a3 3 0 0 1 6 0"/>')}</div>
                        <div>
                            <div class="nctm-title">NEXUS <span>MATRIZ</span></div>
                            <div class="nctm-sub"><span class="nctm-dot"></span>Compra &amp; Ticket · GitHub</div>
                        </div>
                    </div>
                    <button type="button" class="nctm-min" title="Minimizar" aria-label="Minimizar" aria-expanded="true">${svg('<path d="m6 9 6 6 6-6"/>')}</button>
                </div>
                <div class="nctm-body">
                    <div class="nctm-status" data-kind="${safeKind}">
                        <span class="nctm-status-ico">${icons[safeKind]}</span>
                        <span class="nctm-status-text">${escapeHtml(message)}</span>
                    </div>
                    <div class="nctm-label">Perfil que será operado</div>
                    <div class="nctm-options" role="radiogroup" aria-label="Perfil que será operado">
                        ${option('teresina', 'TE')}
                        ${option('palmas', 'PA')}
                    </div>
                    <button type="button" id="nctm-load">
                        <span class="nctm-spin" aria-hidden="true"></span>
                        <span class="nctm-btn-txt">Carregar perfil selecionado</span>
                        <span class="nctm-arrow" aria-hidden="true">${svg('<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>')}</span>
                    </button>
                    <div class="nctm-note">Apenas um canal é carregado por vez. Solicitações Compra/Ticket com ecossistema identificado são abertas automaticamente.</div>
                </div>
            </div>`;
        document.body.appendChild(box);

        const setStatus = (statusKind, text) => {
            const status = box.querySelector('.nctm-status');
            if (!status) return;
            const k = icons[statusKind] ? statusKind : 'info';
            status.dataset.kind = k;
            status.querySelector('.nctm-status-ico').innerHTML = icons[k];
            status.querySelector('.nctm-status-text').textContent = text;
        };

        const minButton = box.querySelector('.nctm-min');
        minButton.onclick = () => {
            const collapsed = box.classList.toggle('collapsed');
            minButton.title = collapsed ? 'Expandir' : 'Minimizar';
            minButton.setAttribute('aria-label', minButton.title);
            minButton.setAttribute('aria-expanded', String(!collapsed));
        };

        const loadButton = box.querySelector('#nctm-load');
        const loadText = box.querySelector('.nctm-btn-txt');
        loadButton.onclick = async () => {
            const ch = box.querySelector('input[name="nctm-channel"]:checked')?.value || '';
            if (!ch) {
                setStatus('warning', 'Selecione TERESINA ou PALMAS antes de continuar.');
                const options = box.querySelector('.nctm-options');
                options.classList.remove('nctm-shake');
                void options.offsetWidth;
                options.classList.add('nctm-shake');
                return;
            }
            loadButton.disabled = true;
            loadButton.classList.add('is-loading');
            loadText.textContent = `Carregando ${CONFIG.channels[ch].label}...`;
            try { await loadChannel(ch, 'seleção manual da Matriz'); }
            catch (error) {
                loadButton.disabled = false;
                loadButton.classList.remove('is-loading');
                loadText.textContent = 'Carregar perfil selecionado';
                setStatus('error', error.message || String(error));
            }
        };
    }
    function removeChooser() { document.getElementById(CONFIG.chooserId)?.remove(); }
    function ensureStyle() {
        if (!document.getElementById('nexus-font-plus-jakarta')) {
            const link = document.createElement('link');
            link.id = 'nexus-font-plus-jakarta';
            link.rel = 'stylesheet';
            link.href = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap';
            (document.head || document.documentElement).appendChild(link);
        }
        if (document.getElementById(CONFIG.styleId)) return;
        const id = `#${CONFIG.chooserId}`;
        const s = document.createElement('style');
        s.id = CONFIG.styleId;
        s.textContent = `
            ${id}{position:fixed;right:20px;bottom:20px;z-index:2147483647;width:min(392px,calc(100vw - 28px));font-family:'Plus Jakarta Sans',system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;-webkit-font-smoothing:antialiased;animation:nctm-in .42s cubic-bezier(.16,1,.3,1) both}
            ${id} *,${id} *::before,${id} *::after{box-sizing:border-box;font-family:inherit}
            ${id} .nctm-card{background:#fff;border:1px solid rgba(15,23,42,.08);border-radius:20px;overflow:hidden;box-shadow:0 1px 2px rgba(15,23,42,.06),0 24px 60px -12px rgba(15,23,42,.38)}
            ${id} .nctm-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 16px 16px 18px;color:#fff;background:radial-gradient(120% 160% at 0% 0%,#4338ca 0%,rgba(67,56,202,0) 58%),radial-gradient(120% 160% at 100% 100%,#7c3aed 0%,rgba(124,58,237,0) 52%),#0b1020}
            ${id} .nctm-brand{display:flex;align-items:center;gap:12px;min-width:0}
            ${id} .nctm-logo{width:40px;height:40px;flex:none;display:grid;place-items:center;border-radius:12px;background:linear-gradient(135deg,rgba(255,255,255,.24),rgba(255,255,255,.06));border:1px solid rgba(255,255,255,.22);box-shadow:inset 0 1px 0 rgba(255,255,255,.25)}
            ${id} .nctm-logo svg{width:20px;height:20px}
            ${id} .nctm-title{font-size:15px;font-weight:800;letter-spacing:.3px;line-height:1.2}
            ${id} .nctm-title span{font-weight:500;opacity:.72}
            ${id} .nctm-sub{display:flex;align-items:center;gap:6px;margin-top:3px;font-size:11.5px;font-weight:500;color:rgba(255,255,255,.72)}
            ${id} .nctm-dot{width:7px;height:7px;border-radius:50%;background:#34d399;animation:nctm-pulse 2s infinite}
            ${id} .nctm-min{width:32px;height:32px;flex:none;display:grid;place-items:center;margin:0;padding:0;border:1px solid rgba(255,255,255,.16);border-radius:10px;background:rgba(255,255,255,.08);color:#fff;cursor:pointer;transition:background .2s}
            ${id} .nctm-min:hover{background:rgba(255,255,255,.2)}
            ${id} .nctm-min svg{width:16px;height:16px;transition:transform .3s}
            ${id}.collapsed .nctm-min svg{transform:rotate(180deg)}
            ${id} .nctm-body{display:grid;gap:14px;padding:16px 18px 18px}
            ${id}.collapsed .nctm-body{display:none}
            ${id} .nctm-status{display:flex;align-items:flex-start;gap:10px;padding:11px 12px;border-radius:12px;border:1px solid #e0e7ff;background:#f5f7ff;color:#3730a3;font-size:12.5px;font-weight:500;line-height:1.5;white-space:pre-line}
            ${id} .nctm-status[data-kind="warning"]{background:#fffbeb;border-color:#fde68a;color:#92400e}
            ${id} .nctm-status[data-kind="error"]{background:#fff1f2;border-color:#fecdd3;color:#be123c}
            ${id} .nctm-status-ico{width:18px;height:18px;flex:none;margin-top:1px}
            ${id} .nctm-status-ico svg{width:100%;height:100%;display:block}
            ${id} .nctm-label{margin-bottom:-4px;font-size:11px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;color:#64748b}
            ${id} .nctm-options{display:grid;grid-template-columns:1fr 1fr;gap:10px}
            ${id} .nctm-opt{position:relative;display:block;margin:0;padding:0;cursor:pointer;font-weight:inherit}
            ${id} .nctm-opt input{position:absolute;width:1px;height:1px;margin:0;opacity:0;pointer-events:none}
            ${id} .nctm-opt-box{display:flex;align-items:center;gap:10px;padding:12px;border:1.5px solid #e2e8f0;border-radius:14px;background:#fff;transition:border-color .2s,background .2s,box-shadow .2s,transform .15s}
            ${id} .nctm-opt:hover .nctm-opt-box{border-color:#c7d2fe;transform:translateY(-1px)}
            ${id} .nctm-opt input:checked + .nctm-opt-box{border-color:#4f46e5;background:#f5f3ff;box-shadow:0 0 0 4px rgba(79,70,229,.12)}
            ${id} .nctm-opt input:focus-visible + .nctm-opt-box{outline:2px solid #4f46e5;outline-offset:2px}
            ${id} .nctm-opt-ico{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:10px;background:#f1f5f9;color:#475569;font-size:12px;font-weight:800;transition:background .2s,color .2s}
            ${id} .nctm-opt input:checked + .nctm-opt-box .nctm-opt-ico{background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff}
            ${id} .nctm-opt-txt{display:flex;flex-direction:column;min-width:0;line-height:1.25}
            ${id} .nctm-opt-txt strong{font-size:13px;font-weight:800;letter-spacing:.2px;color:#0f172a}
            ${id} .nctm-opt-txt small{margin-top:2px;font-size:11px;font-weight:500;color:#94a3b8}
            ${id} .nctm-check{width:18px;height:18px;flex:none;margin-left:auto;display:grid;place-items:center;border:1.5px solid #cbd5e1;border-radius:50%;color:#fff;transition:background .2s,border-color .2s}
            ${id} .nctm-check svg{width:11px;height:11px;opacity:0;transform:scale(.5);transition:opacity .2s,transform .2s}
            ${id} .nctm-opt input:checked + .nctm-opt-box .nctm-check{background:#4f46e5;border-color:#4f46e5}
            ${id} .nctm-opt input:checked + .nctm-opt-box .nctm-check svg{opacity:1;transform:scale(1)}
            ${id} #nctm-load{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;height:46px;margin:0;padding:0 16px;border:0;border-radius:13px;background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff;font-size:13.5px;font-weight:700;letter-spacing:.2px;cursor:pointer;box-shadow:0 10px 24px -8px rgba(79,70,229,.6);transition:transform .15s,box-shadow .2s,filter .2s}
            ${id} #nctm-load:hover{transform:translateY(-1px);filter:brightness(1.07)}
            ${id} #nctm-load:active{transform:translateY(0)}
            ${id} #nctm-load:disabled{opacity:.75;cursor:wait;transform:none;filter:none}
            ${id} .nctm-arrow{width:16px;height:16px;display:grid;transition:transform .2s}
            ${id} .nctm-arrow svg{width:100%;height:100%}
            ${id} #nctm-load:hover .nctm-arrow{transform:translateX(3px)}
            ${id} .nctm-spin{display:none;width:16px;height:16px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:nctm-spin .7s linear infinite}
            ${id} #nctm-load.is-loading .nctm-spin{display:block}
            ${id} #nctm-load.is-loading .nctm-arrow{display:none}
            ${id} .nctm-note{padding-top:12px;border-top:1px dashed #e2e8f0;font-size:11.5px;line-height:1.5;color:#64748b}
            ${id} .nctm-options.nctm-shake{animation:nctm-shake .4s}
            @keyframes nctm-in{from{opacity:0;transform:translateY(16px) scale(.98)}to{opacity:1;transform:none}}
            @keyframes nctm-pulse{0%{box-shadow:0 0 0 0 rgba(52,211,153,.6)}70%{box-shadow:0 0 0 7px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
            @keyframes nctm-spin{to{transform:rotate(360deg)}}
            @keyframes nctm-shake{0%,100%{transform:translateX(0)}20%,60%{transform:translateX(-5px)}40%,80%{transform:translateX(5px)}}
            @media (max-width:420px){${id}{right:14px;bottom:14px}}
            @media (prefers-reduced-motion:reduce){${id},${id} *{animation:none!important;transition:none!important}}
        `;
        (document.head || document.documentElement).appendChild(s);
    }
    function escapeHtml(v) { return String(v??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch])); }

    function firebaseGet(path) { return requestJson(`https://${new URL(CONFIG.firebaseBase).host}/${String(path).replace(/^\/+/, '')}.json?ts=${Date.now()}`); }
    function requestText(url) { return new Promise((resolve,reject)=>GM_xmlhttpRequest({method:'GET',url,timeout:CONFIG.timeoutMs,headers:{'Cache-Control':'no-cache'},onload:r=>r.status>=200&&r.status<300?resolve(String(r.responseText||'')):reject(new Error(`HTTP ${r.status}`)),onerror:()=>reject(new Error('Falha de rede.')),ontimeout:()=>reject(new Error('Tempo esgotado.'))})); }
    async function requestJson(url) { const t=await requestText(url); try{return JSON.parse(t)}catch{throw new Error('JSON inválido.')} }
    function validateCode(code) { if(typeof code!=='string'||code.length<CONFIG.minCodeBytes)throw new Error('Código remoto vazio ou muito pequeno.'); new Function('GM_getValue','GM_setValue','GM_deleteValue','GM_xmlhttpRequest','GM_registerMenuCommand','GM_addStyle',code); }
    function executeCode(code,name) { new Function('GM_getValue','GM_setValue','GM_deleteValue','GM_xmlhttpRequest','GM_registerMenuCommand','GM_addStyle',`${code}\n//# sourceURL=${name}`)(GM_getValue,GM_setValue,GM_deleteValue,GM_xmlhttpRequest,GM_registerMenuCommand,GM_addStyle); }
    async function sha256(text) { try{const d=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));return[...new Uint8Array(d)].map(b=>b.toString(16).padStart(2,'0')).join('')}catch{return''} }
    function registerMenus() { if(typeof GM_registerMenuCommand!=='function')return; GM_registerMenuCommand('Matriz Compra & Ticket - escolher TERESINA/PALMAS',()=>{if(!isTargetReportPage())return window.alert('Abra primeiro a página da grade de Cobranças.');showChooser('Escolha manualmente o perfil que a Matriz deve operar.','info')}); Object.entries(CONFIG.channels).forEach(([ch,cfg])=>GM_registerMenuCommand(`Limpar cache Matriz Compra & Ticket - ${cfg.label}`,()=>GM_deleteValue(cfg.cacheKey))); }
})();
