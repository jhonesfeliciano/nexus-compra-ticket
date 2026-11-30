(() => {
    'use strict';

    const CONFIG = {
        ecosystemKey: 'teresina',
        ecosystemLabel: 'TERESINA',
        firebaseDb: 'https://acompanhamentos-reta-final-default-rtdb.firebaseio.com',
        integrationBase: 'Ciclo-semanas-integracao',
        dataRoot: 'Ciclo-semanas-setores',
        panelId: 'nexusCompraTicketPanel',
        openerId: 'nexusCompraTicketOpen',
        panelHiddenKey: 'nexusCompraTicketPanelHidden_teresina',
        releaseVersion: '1.3.3'
    };

    const state = { lastRequest: null, data: [], profiles: [] };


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

    function reportHeaderInfo(table) {
        if (!table) return null;
        const rows = [...table.querySelectorAll('tr')];
        const candidates = rows.map(tr => ({
            tr,
            ths: [...tr.children].filter(cell => cell.tagName === 'TH')
        })).filter(item => item.ths.length >= 4);
        candidates.sort((a, b) => b.ths.length - a.ths.length);
        const headerRow = candidates[0];
        if (!headerRow) return null;
        const headers = headerRow.ths.map(th => ({
            id: normalizeHeader(th.id || ''),
            label: normalizeHeader(th.innerText || th.textContent || '')
        }));
        const findIndex = aliases => headers.findIndex(h => aliases.some(alias => {
            const wanted = normalizeHeader(alias);
            return h.id === wanted || h.label === wanted || h.label.includes(wanted);
        }));
        const indexes = {
            week: findIndex(['SEMANA']),
            region: findIndex(['REGIAO']),
            total: findIndex(['TOTALGERAL', 'TOTAL']),
            ticket: findIndex(['C5407196655334160411', 'TICKET MEDIO'])
        };
        if (Object.values(indexes).some(index => index < 0)) return null;
        return { headerRow: headerRow.tr, headers, indexes };
    }

    function findReportTable() {
        const tables = [...document.querySelectorAll('table')];
        return tables.find(table => {
            const info = reportHeaderInfo(table);
            if (!info) return false;
            return [...table.querySelectorAll('tr')].some(tr => {
                if (tr === info.headerRow) return false;
                const cells = [...tr.children].filter(cell => cell.tagName === 'TD');
                return cells.length >= info.headers.length &&
                    !cells.some(cell => cell.classList.contains('a-IRR-aggregate'));
            });
        }) || null;
    }

    function cellForReportColumn(row, aliases, fallbackIndex) {
        const byHeader = cellByHeader(row, aliases);
        if (byHeader) return byHeader;
        const cells = [...row.children].filter(cell => cell.tagName === 'TD');
        return fallbackIndex >= 0 ? (cells[fallbackIndex] || null) : null;
    }

    function distributorFromControlRow(row) {
        const cells = [...row.children].filter(cell => cell.tagName === 'TH' || cell.tagName === 'TD');
        if (cells.length !== 1) return '';
        const text = String(cells[0].innerText || cells[0].textContent || '').replace(/\s+/g, ' ').trim();
        const match = text.match(/^Distribuidor\s*:\s*(.+)$/i);
        return String(match?.[1] || '').trim();
    }

    function isTargetReportPage() {
        return Boolean(findReportTable());
    }


    if (!isTargetReportPage()) {
        console.info(`[NEXUS Compra & Ticket/${CONFIG.ecosystemLabel}] Página sem a grade de Cobranças; módulo não iniciado.`);
        return;
    }

    start().catch(error => console.error(`[NEXUS Compra & Ticket/${CONFIG.ecosystemLabel}]`, error));

    async function start() {
        installStyles();
        panel();
        await loadProfiles();
        await preselectPendingRequest();
        setInterval(monitorCancellation, 3500);
    }

    function normalize(value) {
        return String(value || '')
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    }

    function canonical(value) {
        return normalize(value)
            .replace(/^(regiao|setor)\s+/, '')
            .replace(/\s+(ac|al|ap|am|ba|ce|df|es|go|ma|mt|ms|mg|pa|pb|pr|pe|pi|rj|rn|rs|ro|rr|sc|sp|se|to)$/, '')
            .trim();
    }

    function profileKey(profile) {
        const normalized = String(profile || 'perfil').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
            .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'perfil';
        let hash = 2166136261;
        for (const ch of String(profile || '')) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619); }
        return `${normalized}_${(hash >>> 0).toString(36)}`;
    }

    function weekNumber(value) {
        const m = String(value || '').match(/(\d+)/);
        return m ? Number(m[1]) : 0;
    }

    function money(value) {
        const clean = String(value || '').replace(/\s/g, '').replace(/R\$/gi, '');
        if (!clean) return NaN;
        if (clean.includes(',') && clean.includes('.')) return Number(clean.replace(/\./g, '').replace(',', '.'));
        if (clean.includes(',')) return Number(clean.replace(/\./g, '').replace(',', '.'));
        return Number(clean.replace(/[^\d.-]/g, ''));
    }

    async function fb(method, path, body) {
        const res = await fetch(`${CONFIG.firebaseDb}/${String(path).replace(/^\/+/, '')}.json`, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        if (!res.ok) throw new Error(`Firebase HTTP ${res.status}`);
        return res.json();
    }

    function convertToArray(value) {
        if (Array.isArray(value)) return value.filter(v => v !== null && v !== undefined);
        if (!value || typeof value !== 'object') return [];
        return Object.values(value).filter(v => v !== null && v !== undefined);
    }

    function extractProfileNames(raw) {
        return [...new Set(convertToArray(raw).map(item => {
            if (typeof item === 'string' || typeof item === 'number') return String(item).trim();
            if (item && typeof item === 'object') return String(item.name || item.nome || item.profile || item.distributor || item.value || '').trim();
            return '';
        }).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }));
    }

    function flattenRequests(raw) {
        if (!raw || typeof raw !== 'object') return [];
        const out = [];
        const walk = (node, key = '') => {
            if (!node || typeof node !== 'object') return;
            const looksLikeRequest = Object.prototype.hasOwnProperty.call(node, 'requestId') ||
                Object.prototype.hasOwnProperty.call(node, 'profile') ||
                Object.prototype.hasOwnProperty.call(node, 'status');
            if (looksLikeRequest) { out.push({ key, ...node }); return; }
            Object.entries(node).forEach(([k, v]) => walk(v, key ? `${key}/${k}` : k));
        };
        walk(raw);
        return out;
    }

    async function loadProfiles() {
        const select = document.getElementById('nexusProfile');
        if (!select) return;
        try {
            const raw = await fb('GET', `${CONFIG.dataRoot}/${CONFIG.ecosystemKey}/profiles`);
            state.profiles = extractProfileNames(raw);
            select.innerHTML = '<option value="">Selecione o distribuidor...</option>' +
                state.profiles.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
            renderStatus(state.profiles.length
                ? `${state.profiles.length} perfis de ${CONFIG.ecosystemLabel} carregados. Capture a tabela ou atenda uma solicitação.`
                : `Nenhum perfil foi encontrado em ${CONFIG.ecosystemLabel}.`, !state.profiles.length);
        } catch (error) {
            console.error(error);
            renderStatus(`Não foi possível carregar os perfis de ${CONFIG.ecosystemLabel}: ${error.message || error}`, true);
        }
    }

    async function preselectPendingRequest() {
        try {
            const raw = await fb('GET', `${CONFIG.integrationBase}/requests`);
            const profileSet = new Set(state.profiles.map(normalize));
            const pending = flattenRequests(raw)
                .filter(req => req?.status === 'pending' && req?.type === 'purchaseMetrics' && req?.profile)
                .filter(req => {
                    const explicit = normalize(req.ecosystemKey || req.workspaceKey || req.dataKey || '');
                    if (explicit) return explicit === normalize(CONFIG.ecosystemKey);
                    return profileSet.has(normalize(req.profile));
                })
                .sort((a, b) => Number(b.requestedAt || 0) - Number(a.requestedAt || 0));
            if (!pending.length) return;
            const request = pending[0];
            const select = document.getElementById('nexusProfile');
            if (select && [...select.options].some(opt => normalize(opt.value) === normalize(request.profile))) {
                const option = [...select.options].find(opt => normalize(opt.value) === normalize(request.profile));
                if (option) select.value = option.value;
            }
            state.lastRequest = request;
            renderStatus(`Solicitação Compra/Ticket encontrada para ${request.profile}. Semanas de origem: ${(request.targetWeeks || []).join(', ') || 'todas'}.`);
        } catch (error) {
            console.warn(`[NEXUS Compra & Ticket/${CONFIG.ecosystemLabel}] Pré-seleção de solicitação falhou.`, error);
        }
    }


    // Atualização 1.3.2: leitura compatível com cabeçalhos em linhas do APEX 26.2; valida o distribuidor antes de capturar.
    // Mantém o cancelamento Firebase introduzido na 1.3.1.
    const cancellationNotifiedIds = new Set();
    const cancellationMonitorStartedAt = Date.now();
    let cancellationMonitorBusy = false;
    let purchaseSendBusy = false;

    function isCancelledStatus(status) {
        return ['cancelled', 'canceled'].includes(String(status || '').toLowerCase());
    }

    function showCancellationModal(profile) {
        document.getElementById('nexusCompraTicketCancelOverlay')?.remove();
        const styleId = 'nexusCompraTicketCancelStyle';
        if (!document.getElementById(styleId)) {
            const m = '#nexusCompraTicketCancelOverlay';
            const style = document.createElement('style');
            style.id = styleId;
            style.textContent = `
                ${m}{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(15,23,42,.55);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);font-family:'Plus Jakarta Sans',system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;-webkit-font-smoothing:antialiased;animation:nct-fade .25s ease both}
                ${m} *{box-sizing:border-box;font-family:inherit}
                ${m} .nct-modal-card{width:100%;max-width:410px;padding:28px 24px 22px;border-radius:22px;background:#fff;color:#0f172a;text-align:center;box-shadow:0 30px 80px -20px rgba(15,23,42,.55);animation:nct-pop .38s cubic-bezier(.16,1,.3,1) both}
                ${m} .nct-modal-ico{width:60px;height:60px;margin:0 auto 16px;display:grid;place-items:center;border-radius:50%;background:#fef2f2;color:#dc2626;box-shadow:0 0 0 8px #fff5f5}
                ${m} .nct-modal-ico svg{width:28px;height:28px}
                ${m} h3{margin:0 0 8px;font-size:19px;font-weight:800;letter-spacing:-.2px;color:#0f172a}
                ${m} p{margin:0 0 22px;font-size:13.5px;line-height:1.6;color:#475569}
                ${m} p strong{font-weight:700;color:#0f172a}
                ${m} button{width:100%;height:46px;margin:0;border:0;border-radius:13px;background:linear-gradient(135deg,#dc2626,#ef4444);color:#fff;font-size:14px;font-weight:700;cursor:pointer;box-shadow:0 10px 24px -8px rgba(220,38,38,.6);transition:transform .15s,filter .2s}
                ${m} button:hover{transform:translateY(-1px);filter:brightness(1.06)}
                ${m} button:focus-visible{outline:3px solid rgba(220,38,38,.35);outline-offset:3px}
                @keyframes nct-fade{from{opacity:0}to{opacity:1}}
                @keyframes nct-pop{from{opacity:0;transform:translateY(12px) scale(.96)}to{opacity:1;transform:none}}
                @media (prefers-reduced-motion:reduce){${m},${m} *{animation:none!important;transition:none!important}}
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        const overlay = document.createElement('div');
        overlay.id = 'nexusCompraTicketCancelOverlay';
        overlay.setAttribute('role', 'alertdialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'nexusCompraTicketCancelTitle');
        const card = document.createElement('div');
        card.className = 'nct-modal-card';
        const icon = document.createElement('div');
        icon.className = 'nct-modal-ico';
        icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>';
        const title = document.createElement('h3');
        title.id = 'nexusCompraTicketCancelTitle';
        title.textContent = 'Solicitação cancelada';
        const message = document.createElement('p');
        const who = document.createElement('strong');
        who.textContent = profile || 'distribuidor';
        message.append('O pedido de Compra e Ticket de ', who, ' foi cancelado no NEXUS. O script está livre e aguardando outra solicitação.');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'OK, entendi';
        const close = () => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
        };
        const onKey = event => { if (event.key === 'Escape') close(); };
        button.addEventListener('click', close);
        document.addEventListener('keydown', onKey, true);
        card.append(icon, title, message, button);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
        button.focus();
    }

    function notifyCancelledRequest(request) {
        if (!request || request.type !== 'purchaseMetrics' || !isCancelledStatus(request.status)) return;
        const id = String(request.requestId || '');
        if (!id || cancellationNotifiedIds.has(id)) return;
        cancellationNotifiedIds.add(id);
        if (String(state.lastRequest?.requestId || '') === id) state.lastRequest = null;
        renderStatus('Solicitação cancelada pelo NEXUS. Aguardando outra solicitação.');
        showCancellationModal(request.profile);
    }

    async function requirePendingPurchaseRequest(request) {
        if (!request?.requestId) throw new Error('Nenhuma solicitação de Compra/Ticket está selecionada.');
        const key = String(request.profileKey || profileKey(request.profile || ''));
        const current = await fb('GET', `${CONFIG.integrationBase}/requests/${key}`);
        if (!current || String(current.requestId || '') !== String(request.requestId)) {
            state.lastRequest = null;
            throw new Error('A solicitação foi substituída. Verifique o novo pedido.');
        }
        if (isCancelledStatus(current.status)) {
            notifyCancelledRequest(current);
            throw new Error('Solicitação cancelada. Aguardando outra solicitação.');
        }
        if (current.type !== 'purchaseMetrics' || current.status !== 'pending') {
            state.lastRequest = null;
            throw new Error('Esta solicitação já foi concluída ou pertence a outra integração.');
        }
        return current;
    }

    async function monitorCancellation() {
        if (cancellationMonitorBusy) return;
        const remembered = state.lastRequest;
        const selected = selectedProfile();
        if (!remembered && !selected) return;
        cancellationMonitorBusy = true;
        try {
            const key = remembered?.profileKey || (remembered?.profile ? profileKey(remembered.profile) : '') || profileKey(selected);
            const current = await fb('GET', `${CONFIG.integrationBase}/requests/${key}`);
            if (current?.type === 'purchaseMetrics' && isCancelledStatus(current.status) &&
                ((remembered && String(remembered.requestId || '') === String(current.requestId || '')) ||
                 Number(current.cancelledAt || 0) >= cancellationMonitorStartedAt)) {
                notifyCancelledRequest(current);
            } else if (remembered && (!current || String(current.requestId || '') !== String(remembered.requestId || '') || current.status !== 'pending')) {
                state.lastRequest = null;
            }
        } catch (error) {
            console.debug(`[NEXUS Compra & Ticket/${CONFIG.ecosystemLabel}] Monitor de cancelamento:`, error);
        } finally {
            cancellationMonitorBusy = false;
        }
    }

    // ETag REST: apenas finaliza o mesmo pedido que ainda está pendente.
    function conditionalFirebaseRequest(method, url, body, etag) {
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method, url, timeout: 30000,
            headers: method === 'GET' ? {'X-Firebase-ETag': 'true'} :
                {'Content-Type': 'application/json', 'If-Match': etag},
            data: body === undefined ? undefined : JSON.stringify(body),
            onload: response => resolve({status: response.status, text: response.responseText || '', headers: response.responseHeaders || ''}),
            onerror: () => reject(new Error('Falha de comunicação com o Firebase.')),
            ontimeout: () => reject(new Error('Tempo esgotado no Firebase.'))
        }));
    }

    async function completeRequestWithoutOverwritingCancellation(request) {
        const key = String(request.profileKey || profileKey(request.profile || ''));
        const url = `${CONFIG.firebaseDb}/${CONFIG.integrationBase}/requests/${key}.json`;
        for (let attempt = 0; attempt < 3; attempt++) {
            const snapshot = await conditionalFirebaseRequest('GET', url);
            if (snapshot.status !== 200) throw new Error(`Firebase HTTP ${snapshot.status} ao verificar a solicitação.`);
            const etag = /^etag:\s*(.+)$/im.exec(snapshot.headers)?.[1]?.trim();
            if (!etag) throw new Error('O Firebase não forneceu ETag. Não concluí a solicitação para evitar uma sobrescrita.');
            const current = JSON.parse(snapshot.text || 'null');
            if (!current || String(current.requestId || '') !== String(request.requestId || '') || current.status !== 'pending') {
                if (isCancelledStatus(current?.status) && String(current?.requestId || '') === String(request.requestId || '')) {
                    notifyCancelledRequest(current);
                } else state.lastRequest = null;
                throw new Error('Solicitação cancelada, concluída ou substituída durante o envio.');
            }
            const completed = {...current, status: 'completed', completedAt: Date.now()};
            const result = await conditionalFirebaseRequest('PUT', url, completed, etag);
            if (result.status >= 200 && result.status < 300) return;
            if (result.status !== 412) throw new Error(`Firebase HTTP ${result.status} ao concluir solicitação.`);
        }
        throw new Error('O pedido mudou durante a finalização. Nenhum cancelamento foi sobrescrito.');
    }

    function extractData() {
        const table = findReportTable();
        if (!table) throw new Error('Não foi possível reconhecer a grade de Cobranças do Oracle APEX. Confira se o relatório filtrado terminou de carregar.');
        const info = reportHeaderInfo(table);
        if (!info) throw new Error('A tabela foi encontrada, mas os cabeçalhos Semana, Região, Total e Ticket Médio não foram identificados.');

        const aliases = {
            week: ['SEMANA'],
            region: ['REGIAO', 'REGIÃO'],
            total: ['TOTALGERAL', 'TOTAL'],
            ticket: ['C5407196655334160411', 'TICKET MEDIO']
        };
        const selected = selectedProfile();
        const selectedKey = normalize(selected);
        let currentDistributor = '';
        const distributorsFound = new Set();
        const data = [];
        const rows = [...table.querySelectorAll('tr')];

        for (const tr of rows) {
            if (tr === info.headerRow) continue;
            const owner = distributorFromControlRow(tr);
            if (owner) {
                currentDistributor = owner;
                distributorsFound.add(normalize(owner));
                continue;
            }
            const cells = [...tr.children].filter(cell => cell.tagName === 'TD');
            if (!cells.length || cells.some(cell => cell.classList.contains('a-IRR-aggregate'))) continue;

            // Quando o APEX apresenta mais de um grupo de Distribuidor, só captura
            // as linhas pertencentes ao perfil selecionado no painel do Tampermonkey.
            if (currentDistributor && selectedKey && normalize(currentDistributor) !== selectedKey) continue;

            const w = cellForReportColumn(tr, aliases.week, info.indexes.week);
            const r = cellForReportColumn(tr, aliases.region, info.indexes.region);
            const t = cellForReportColumn(tr, aliases.total, info.indexes.total);
            const tk = cellForReportColumn(tr, aliases.ticket, info.indexes.ticket);
            const week = weekNumber(w?.innerText || w?.textContent);
            const region = String(r?.innerText || r?.textContent || '').replace(/\s+/g, ' ').trim();
            const total = money(t?.innerText || t?.textContent);
            const ticketMedio = money(tk?.innerText || tk?.textContent);
            if (!week || !region || !Number.isFinite(total) || !Number.isFinite(ticketMedio)) continue;
            data.push({ week, region, regionKey: canonical(region), total, ticketMedio, key: `${week}|${canonical(region)}`, distributor: currentDistributor || selected });
        }

        if (distributorsFound.size && selectedKey && !distributorsFound.has(selectedKey)) {
            const names = [...distributorsFound].join(', ');
            throw new Error(`O cabeçalho do relatório não corresponde ao distribuidor selecionado (${selected}). Revise o filtro APEX. Distribuidores encontrados: ${names}.`);
        }
        if (!data.length) throw new Error('A grade foi reconhecida, mas nenhuma linha válida do distribuidor selecionado foi extraída. Confira o filtro APEX e aguarde a tabela terminar de carregar.');
        state.data = data;
        renderStatus(`${data.length} linhas capturadas. Distribuidor: ${selected || data[0].distributor || 'não identificado'}. Semanas: ${[...new Set(data.map(x => x.week))].sort((a,b) => a-b).join(', ')}`);
        return data;
    }

    function makePayload(request) {
        const wantedWeeks = Array.isArray(request?.targetWeeks) ? request.targetWeeks.map(Number) : null;
        const mappings = Array.isArray(request?.mappings) ? request.mappings : [];
        const metrics = {};
        const source = state.data.length ? state.data : extractData();
        for (const row of source) {
            if (wantedWeeks && wantedWeeks.length && !wantedWeeks.includes(row.week)) continue;
            metrics[row.key] = { total: row.total, ticketMedio: row.ticketMedio, region: row.region, sourceWeek: row.week };
        }
        for (const map of mappings) {
            const wk = Number(map.sourceWeek);
            const sectorKey = canonical(map.sector);
            const found = source.find(r => r.week === wk && r.regionKey === sectorKey);
            if (found) metrics[`${wk}|${sectorKey}`] = { total: found.total, ticketMedio: found.ticketMedio, region: found.region, sourceWeek: wk };
        }
        return metrics;
    }

    function selectedProfile() {
        return String(document.getElementById('nexusProfile')?.value || '').trim();
    }

    async function checkRequest() {
        const profile = selectedProfile();
        if (!profile) throw new Error('Selecione o mesmo distribuidor/perfil selecionado no Nexus.');
        const key = profileKey(profile);
        const req = await fb('GET', `${CONFIG.integrationBase}/requests/${key}`);
        if (req?.type === 'purchaseMetrics' && isCancelledStatus(req.status)) notifyCancelledRequest(req);
        if (!req || !req.requestId || req.status !== 'pending') throw new Error('Nenhuma solicitação pendente para este perfil.');
        if (req.type !== 'purchaseMetrics') throw new Error('A solicitação pendente deste perfil pertence a outra integração. No Nexus, use “Solicitar Compra e Ticket”.');
        const explicit = normalize(req.ecosystemKey || req.workspaceKey || req.dataKey || '');
        if (explicit && explicit !== normalize(CONFIG.ecosystemKey)) throw new Error(`Esta solicitação pertence ao perfil ${String(req.ecosystemName || req.ecosystemKey || '').toUpperCase() || 'de outro ecossistema'}.`);
        state.lastRequest = req;
        renderStatus(`Solicitação encontrada para ${req.profile}. Semanas de origem: ${(req.targetWeeks || []).join(', ') || 'todas'}.`);
        return req;
    }

    async function sendRequest() {
        if (purchaseSendBusy) return;
        purchaseSendBusy = true;
        try {
            const currentProfile = selectedProfile();
            if (!currentProfile) throw new Error('Selecione o distribuidor/perfil antes de enviar.');
            let req = state.lastRequest;
            if (!req || normalize(req.profile) !== normalize(currentProfile) || req.status !== 'pending' || req.type !== 'purchaseMetrics') {
                req = await checkRequest();
            }
            req = await requirePendingPurchaseRequest(req);
            if (!state.data.length) extractData();
            const metrics = makePayload(req);
            if (!Object.keys(metrics).length) throw new Error('Nenhuma linha encontrada para as semanas solicitadas.');
            req = await requirePendingPurchaseRequest(req);
            const key = String(req.profileKey || profileKey(req.profile || currentProfile));
            const payload = {
                version: 3, type: 'purchaseMetrics', requestId: req.requestId,
                profile: req.profile || currentProfile, profileKey: key,
                ecosystemKey: CONFIG.ecosystemKey, ecosystemName: CONFIG.ecosystemLabel,
                requestedAt: req.requestedAt, createdAt: Date.now(), status: 'ready',
                source: 'tampermonkey-relatorio-cobrancas-github', sourceRelease: CONFIG.releaseVersion,
                metrics, rowsCaptured: state.data.length
            };
            await fb('PUT', `${CONFIG.integrationBase}/results/${key}`, payload);
            await requirePendingPurchaseRequest(req);
            await completeRequestWithoutOverwritingCancellation(req);
            state.lastRequest = null;
            renderStatus(`Enviado com sucesso: ${Object.keys(metrics).length} combinações de Semana + Região.`);
        } finally {
            purchaseSendBusy = false;
        }
    }

    function setPanelHidden(hidden) {
        const box = document.getElementById(CONFIG.panelId);
        const opener = document.getElementById(CONFIG.openerId);
        if (!box || !opener) return;
        box.classList.toggle('is-hidden', hidden);
        opener.classList.toggle('is-visible', hidden);
        try { localStorage.setItem(CONFIG.panelHiddenKey, hidden ? '1' : '0'); } catch (_) {}
    }

    function panel() {
        if (document.getElementById(CONFIG.panelId) || !isTargetReportPage()) return;
        const svg = paths => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
        const ico = {
            bag: svg('<path d="M6 7h12l1 13H5L6 7Z"/><path d="M9 7a3 3 0 0 1 6 0"/>'),
            hide: svg('<path d="M5 12h14"/>'),
            refresh: svg('<path d="M20 11a8 8 0 0 0-14.9-3.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3.9L20 16"/><path d="M20 20v-4h-4"/>'),
            table: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M9 10v10"/>'),
            search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
            send: svg('<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7Z"/>')
        };

        const box = document.createElement('div');
        box.id = CONFIG.panelId;
        box.innerHTML = `
            <div class="nexus-head">
                <div class="nexus-brand">
                    <div class="nexus-logo">${ico.bag}</div>
                    <div>
                        <div class="nexus-title">Compra &amp; Ticket <span class="nexus-version">v${CONFIG.releaseVersion}</span></div>
                        <div class="nexus-sub"><span class="nexus-dot"></span>${CONFIG.ecosystemLabel} · Nexus GitHub</div>
                    </div>
                </div>
                <button id="nexusHide" class="nexus-hide" type="button" title="Ocultar painel" aria-label="Ocultar painel">${ico.hide}</button>
            </div>
            <div class="nexus-body">
                <label class="nexus-label" for="nexusProfile">Distribuidor / Perfil do Nexus</label>
                <div class="nexus-profile-row">
                    <select id="nexusProfile"><option value="">Carregando perfis...</option></select>
                    <button id="nexusRefreshProfiles" class="nexus-icon-btn" type="button" title="Atualizar perfis" aria-label="Atualizar perfis">${ico.refresh}</button>
                </div>
                <div class="nexus-actions">
                    <button id="nexusCapture" class="nexus-step" type="button"><span class="nexus-num">1</span><span class="nexus-step-txt">Capturar tabela</span>${ico.table}</button>
                    <button id="nexusCheck" class="nexus-step" type="button"><span class="nexus-num">2</span><span class="nexus-step-txt">Ver solicitação</span>${ico.search}</button>
                    <button id="nexusSend" class="nexus-primary" type="button"><span class="nexus-spin" aria-hidden="true"></span><span class="nexus-num">3</span><span>Atender solicitação e enviar</span>${ico.send}</button>
                </div>
                <div id="nexusTmStatus" data-kind="info">Carregando perfis de ${CONFIG.ecosystemLabel}...</div>
            </div>`;

        const opener = document.createElement('button');
        opener.id = CONFIG.openerId;
        opener.type = 'button';
        opener.title = `Mostrar painel Nexus Compra & Ticket • ${CONFIG.ecosystemLabel}`;
        opener.innerHTML = `<span class="nexus-open-icon">${ico.bag}</span><span>Compra &amp; Ticket</span><span class="nexus-open-tag">${CONFIG.ecosystemLabel}</span>`;
        document.body.appendChild(box);
        document.body.appendChild(opener);

        const sendButton = document.getElementById('nexusSend');
        const refreshButton = document.getElementById('nexusRefreshProfiles');
        document.getElementById('nexusHide').onclick = () => setPanelHidden(true);
        opener.onclick = () => setPanelHidden(false);
        document.getElementById('nexusCapture').onclick = () => { try { extractData(); } catch(e) { renderStatus(e.message, true); } };
        document.getElementById('nexusCheck').onclick = async () => { try { await checkRequest(); } catch(e) { renderStatus(e.message, true); } };
        sendButton.onclick = async () => {
            if (sendButton.disabled) return;
            sendButton.disabled = true;
            sendButton.classList.add('is-loading');
            try { renderStatus('Enviando...'); await sendRequest(); }
            catch(e) { console.error(e); renderStatus(e.message, true); }
            finally {
                sendButton.disabled = false;
                sendButton.classList.remove('is-loading');
            }
        };
        refreshButton.onclick = async () => {
            if (refreshButton.classList.contains('is-spinning')) return;
            refreshButton.classList.add('is-spinning');
            try { state.lastRequest = null; await loadProfiles(); await preselectPendingRequest(); }
            finally { refreshButton.classList.remove('is-spinning'); }
        };
        document.getElementById('nexusProfile').onchange = () => { state.lastRequest = null; };

        let hidden = false;
        try { hidden = localStorage.getItem(CONFIG.panelHiddenKey) === '1'; } catch (_) {}
        setPanelHidden(hidden);
    }

    function renderStatus(text, error = false) {
        const el = document.getElementById('nexusTmStatus');
        if (!el) return;
        el.textContent = text;
        el.className = error ? 'error' : '';
        el.dataset.kind = error ? 'error'
            : /^Enviado com sucesso/i.test(text) ? 'success'
            : /cancelad/i.test(text) ? 'warning'
            : /^Enviando/i.test(text) ? 'loading'
            : 'info';
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
    }

    function installStyles() {
        if (document.getElementById('nexusCompraTicketGithubStyles')) return;
        const themes = {
            teresina: { a: '#0f766e', b: '#14b8a6', soft: '#f0fdfa', border: '#99f6e4', ring: 'rgba(20,184,166,.18)', glow: 'rgba(13,148,136,.55)' },
            palmas: { a: '#6d28d9', b: '#a855f7', soft: '#faf5ff', border: '#e9d5ff', ring: 'rgba(168,85,247,.18)', glow: 'rgba(124,58,237,.55)' }
        };
        const theme = themes[CONFIG.ecosystemKey] || themes.palmas;
        const P = `#${CONFIG.panelId}`;
        const O = `#${CONFIG.openerId}`;
        const font = `'Plus Jakarta Sans',system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif`;
        const icon = (paths, color = '#000') => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='${color}' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${paths}</svg>`)}")`;
        const icons = {
            info: icon("<circle cx='12' cy='12' r='9'/><path d='M12 11v5'/><path d='M12 8h.01'/>"),
            success: icon("<circle cx='12' cy='12' r='9'/><path d='m8 12 3 3 5-6'/>"),
            warning: icon("<path d='M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z'/><path d='M12 9v4'/><path d='M12 17h.01'/>"),
            error: icon("<circle cx='12' cy='12' r='9'/><path d='m15 9-6 6'/><path d='m9 9 6 6'/>"),
            chevron: icon("<path d='m6 9 6 6 6-6'/>", '#64748b')
        };
        const headBg = `radial-gradient(120% 160% at 0% 0%,${theme.a} 0%,rgba(11,16,32,0) 60%),radial-gradient(120% 160% at 100% 100%,${theme.b} 0%,rgba(11,16,32,0) 52%),#0b1020`;

        if (!document.getElementById('nexus-font-plus-jakarta')) {
            const link = document.createElement('link');
            link.id = 'nexus-font-plus-jakarta';
            link.rel = 'stylesheet';
            link.href = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap';
            (document.head || document.documentElement).appendChild(link);
        }

        const style = document.createElement('style');
        style.id = 'nexusCompraTicketGithubStyles';
        style.textContent = `
            ${P}{position:fixed;right:20px;bottom:20px;z-index:2147483647;width:min(392px,calc(100vw - 28px));font-family:${font};font-size:13px;color:#0f172a;background:#fff;border:1px solid rgba(15,23,42,.08);border-radius:20px;overflow:hidden;box-shadow:0 1px 2px rgba(15,23,42,.06),0 24px 60px -12px rgba(15,23,42,.38);-webkit-font-smoothing:antialiased;animation:nct-in .42s cubic-bezier(.16,1,.3,1) both}
            ${P}.is-hidden{display:none!important}
            ${P} *,${P} *::before,${P} *::after{box-sizing:border-box;font-family:inherit}
            ${P} .nexus-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 16px 16px 18px;color:#fff;background:${headBg}}
            ${P} .nexus-brand{display:flex;align-items:center;gap:12px;min-width:0}
            ${P} .nexus-logo{width:40px;height:40px;flex:none;display:grid;place-items:center;border-radius:12px;background:linear-gradient(135deg,rgba(255,255,255,.24),rgba(255,255,255,.06));border:1px solid rgba(255,255,255,.22);box-shadow:inset 0 1px 0 rgba(255,255,255,.25)}
            ${P} .nexus-logo svg{width:20px;height:20px}
            ${P} .nexus-title{display:flex;align-items:center;flex-wrap:wrap;gap:8px;font-size:15px;font-weight:800;letter-spacing:.2px;line-height:1.2}
            ${P} .nexus-version{padding:2px 7px;border-radius:999px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.18);font-size:10px;font-weight:600;letter-spacing:.2px}
            ${P} .nexus-sub{display:flex;align-items:center;gap:6px;margin-top:3px;font-size:11.5px;font-weight:500;color:rgba(255,255,255,.72)}
            ${P} .nexus-dot{width:7px;height:7px;flex:none;border-radius:50%;background:#34d399;animation:nct-pulse 2s infinite}
            ${P} .nexus-hide{width:32px;height:32px;flex:none;display:grid;place-items:center;margin:0;padding:0;border:1px solid rgba(255,255,255,.16);border-radius:10px;background:rgba(255,255,255,.08);color:#fff;cursor:pointer;transition:background .2s}
            ${P} .nexus-hide:hover{background:rgba(255,255,255,.2)}
            ${P} .nexus-hide svg{width:16px;height:16px}
            ${P} .nexus-body{display:grid;gap:12px;padding:16px 18px 18px}
            ${P} .nexus-label{display:block;margin:0 0 -4px;font-size:11px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;color:#64748b}
            ${P} .nexus-profile-row{display:grid;grid-template-columns:1fr 46px;gap:8px}
            ${P} select{-webkit-appearance:none;appearance:none;width:100%;height:46px;margin:0;padding:0 40px 0 14px;border:1.5px solid #e2e8f0;border-radius:13px;background:#fff ${icons.chevron} no-repeat right 14px center/16px;color:#0f172a;font-size:13.5px;font-weight:700;cursor:pointer;outline:none;transition:border-color .2s,box-shadow .2s}
            ${P} select:hover{border-color:#cbd5e1}
            ${P} select:focus{border-color:${theme.b};box-shadow:0 0 0 4px ${theme.ring}}
            ${P} .nexus-icon-btn{width:46px;height:46px;display:grid;place-items:center;margin:0;padding:0;border:1.5px solid #e2e8f0;border-radius:13px;background:#fff;color:#475569;cursor:pointer;transition:border-color .2s,color .2s,background .2s}
            ${P} .nexus-icon-btn:hover{border-color:${theme.border};background:${theme.soft};color:${theme.a}}
            ${P} .nexus-icon-btn svg{width:18px;height:18px}
            ${P} .nexus-icon-btn.is-spinning svg{animation:nct-spin .8s linear infinite}
            ${P} .nexus-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}
            ${P} .nexus-step{display:flex;align-items:center;gap:8px;min-width:0;height:44px;margin:0;padding:0 10px;border:1.5px solid #e2e8f0;border-radius:12px;background:#f8fafc;color:#0f172a;font-size:12.5px;font-weight:700;text-align:left;cursor:pointer;transition:border-color .2s,background .2s,transform .15s}
            ${P} .nexus-step:hover{border-color:${theme.border};background:${theme.soft};transform:translateY(-1px)}
            ${P} .nexus-step:active{transform:translateY(0)}
            ${P} .nexus-step svg{width:16px;height:16px;flex:none;margin-left:auto;color:#94a3b8}
            ${P} .nexus-step-txt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
            ${P} .nexus-num{width:22px;height:22px;flex:none;display:grid;place-items:center;border-radius:7px;background:#e2e8f0;color:#334155;font-size:11px;font-weight:800;transition:background .2s,color .2s}
            ${P} .nexus-step:hover .nexus-num{background:${theme.a};color:#fff}
            ${P} .nexus-primary{grid-column:1/-1;display:flex;align-items:center;justify-content:center;gap:9px;height:48px;margin:0;padding:0 16px;border:0;border-radius:13px;background:linear-gradient(135deg,${theme.a},${theme.b});color:#fff;font-size:13.5px;font-weight:700;letter-spacing:.2px;cursor:pointer;box-shadow:0 10px 24px -8px ${theme.glow};transition:transform .15s,filter .2s,box-shadow .2s}
            ${P} .nexus-primary:hover{transform:translateY(-1px);filter:brightness(1.07)}
            ${P} .nexus-primary:active{transform:translateY(0)}
            ${P} .nexus-primary:disabled{opacity:.8;cursor:wait;transform:none;filter:none}
            ${P} .nexus-primary .nexus-num{background:rgba(255,255,255,.2);color:#fff}
            ${P} .nexus-primary svg{width:16px;height:16px;flex:none}
            ${P} .nexus-spin{display:none;width:15px;height:15px;flex:none;border:2px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;animation:nct-spin .7s linear infinite}
            ${P} .nexus-primary.is-loading .nexus-spin{display:block}
            ${P} .nexus-primary.is-loading .nexus-num,${P} .nexus-primary.is-loading svg{display:none}
            ${P} #nexusTmStatus{--nct-ico:${icons.info};display:flex;align-items:flex-start;gap:10px;margin:0;padding:11px 12px;border-radius:12px;border:1px solid #e2e8f0;background:#f8fafc;color:#475569;font-size:12.5px;font-weight:500;line-height:1.5}
            ${P} #nexusTmStatus::before{content:'';width:16px;height:16px;flex:none;margin-top:2px;background:currentColor;-webkit-mask:var(--nct-ico) center/contain no-repeat;mask:var(--nct-ico) center/contain no-repeat}
            ${P} #nexusTmStatus[data-kind="success"]{--nct-ico:${icons.success};background:#ecfdf5;border-color:#a7f3d0;color:#047857}
            ${P} #nexusTmStatus[data-kind="warning"]{--nct-ico:${icons.warning};background:#fffbeb;border-color:#fde68a;color:#92400e}
            ${P} #nexusTmStatus[data-kind="error"]{--nct-ico:${icons.error};background:#fff1f2;border-color:#fecdd3;color:#be123c}
            ${P} #nexusTmStatus[data-kind="loading"]{background:${theme.soft};border-color:${theme.border};color:${theme.a}}
            ${P} #nexusTmStatus[data-kind="loading"]::before{width:14px;height:14px;margin-top:3px;background:none;-webkit-mask:none;mask:none;border:2px solid currentColor;border-top-color:transparent;border-radius:50%;animation:nct-spin .7s linear infinite}
            ${O}{display:none;position:fixed;right:20px;bottom:20px;z-index:2147483647;align-items:center;gap:9px;margin:0;padding:7px 14px 7px 7px;border:1px solid rgba(255,255,255,.12);border-radius:999px;background:${headBg};color:#fff;font-family:${font};font-size:12.5px;font-weight:700;letter-spacing:.2px;cursor:pointer;box-shadow:0 14px 30px -10px rgba(15,23,42,.6);-webkit-font-smoothing:antialiased;transition:transform .15s,box-shadow .2s}
            ${O}.is-visible{display:flex;animation:nct-in .35s cubic-bezier(.16,1,.3,1) both}
            ${O}:hover{transform:translateY(-2px);box-shadow:0 18px 36px -10px rgba(15,23,42,.7)}
            ${O} .nexus-open-icon{width:30px;height:30px;display:grid;place-items:center;border-radius:50%;background:linear-gradient(135deg,${theme.a},${theme.b})}
            ${O} .nexus-open-icon svg{width:15px;height:15px}
            ${O} .nexus-open-tag{padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.14);font-size:10px;font-weight:600;letter-spacing:.3px}
            @keyframes nct-in{from{opacity:0;transform:translateY(16px) scale(.98)}to{opacity:1;transform:none}}
            @keyframes nct-pulse{0%{box-shadow:0 0 0 0 rgba(52,211,153,.6)}70%{box-shadow:0 0 0 7px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
            @keyframes nct-spin{to{transform:rotate(360deg)}}
            @media (max-width:420px){${P},${O}{right:14px;bottom:14px}}
            @media (prefers-reduced-motion:reduce){${P},${P} *,${P} *::before,${O}{animation:none!important;transition:none!important}}
        `;
        (document.head || document.documentElement).appendChild(style);
    }
})();
