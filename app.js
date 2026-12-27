'use strict';
(() => {
  const API = 'https://api.spotify.com/v1';
  const ACCOUNTS = 'https://accounts.spotify.com';
  const SCOPES = 'user-read-playback-state user-modify-playback-state playlist-read-private playlist-read-collaborative';
  const CLIP_MS = 30000;   // egy részlet hossza
  const EDGE_MS = 10000;   // a szám elejéből és végéből ennyit kerülünk
  const STALE_MS = 15 * 60000; // ennél régebbi, félbemaradt lejátszást már nem állítunk le
  const WAKE_TEST_S = 90;
  const AFTER_MS = 60000;  // „szóljon tovább” módban ennyi maradjon a részlet után

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Tárolás ----------
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem('idovonal.' + key);
        return v === null ? fallback : JSON.parse(v);
      } catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('idovonal.' + key, JSON.stringify(value)); return true; } catch { return false; }
    },
    del(...keys) {
      for (const k of keys) try { localStorage.removeItem('idovonal.' + k); } catch { /* nincs tárhely */ }
    }
  };

  // ---------- Hibák ----------
  class AppError extends Error {
    constructor(message, { status = 0, code = '' } = {}) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  const TXT = {
    relogin: 'Lejárt a belépésed. A Beállításban lépj be újra a Spotifyjal.',
    network: 'Nem érem el a Spotifyt. Ellenőrizd az internetkapcsolatot, majd próbáld újra.',
    noDevice: 'Nem találok aktív lejátszó eszközt. Nyisd meg a Spotify appot, indíts el benne egy számot, hagyd szólni, gyere vissza ide, majd „Frissítés”.',
    premium: 'A lejátszáshoz Spotify Premium kell. Ellenőrizd, hogy a prémiumos fiókoddal léptél-e be.',
    notAllowed: 'Ez a Spotify-fiók nincs az app engedélyezett felhasználói között. Az app tulajdonosa a developer.spotify.com oldalon, a User Management fülön tudja felvenni.',
    otherBrowser: 'A belépés nem abban a böngészőben fejeződött be, ahol elindult (például Chrome helyett Safariban), vagy közben törlődtek az oldal adatai. Nyisd meg az oldalt abban a böngészőben, amelyikben játszani szeretnél, és ott lépj be újra. Ha ismét átugrik: Beállítások → Appok → Chrome → Alapértelmezett böngésző → Chrome.'
  };

  function waitText(seconds) {
    if (!seconds) return 'Várj egy kicsit, majd próbáld újra.';
    if (seconds < 60) return `Próbáld újra ${Math.ceil(seconds)} másodperc múlva.`;
    if (seconds < 5400) return `Próbáld újra ${Math.ceil(seconds / 60)} perc múlva.`;
    return `Próbáld újra kb. ${Math.ceil(seconds / 3600)} óra múlva.`;
  }

  function limitError(seconds, quota) {
    return new AppError(
      (quota ? 'Elfogyott a Spotify által engedélyezett lekérési keret. ' : 'Túl sok kérés ment rövid idő alatt a Spotifynak. ') + waitText(seconds),
      { status: 429, code: quota ? 'QUOTA' : 'RATE' }
    );
  }

  function httpError(status, bodyText, path) {
    let message = bodyText || '';
    let reason = '';
    try {
      const e = JSON.parse(bodyText).error || {};
      message = e.message || '';
      reason = e.reason || '';
    } catch { /* a 403 néha sima szöveg */ }
    const isPlayer = path.includes('/me/player');
    if (status === 403) {
      if (/not be registered|not registered/i.test(message)) return new AppError(TXT.notAllowed, { status, code: 'USER' });
      if (/scope/i.test(message)) return new AppError('Hiányzik egy engedély. Jelentkezz ki, majd lépj be újra, és fogadd el a kért engedélyeket.', { status, code: 'SCOPE' });
      if (reason === 'PREMIUM_REQUIRED' || /premium/i.test(message)) return new AppError(TXT.premium, { status, code: 'PREMIUM' });
      if (isPlayer && /restrict/i.test(message)) return new AppError('Az eszköz most nem fogadja el ezt a parancsot. Válassz másik eszközt, vagy indíts el egy számot a Spotify appban, és próbáld újra.', { status, code: 'RESTRICTED' });
      if (isPlayer) return new AppError('A Spotify elutasította a kérést. Két gyakori oka van: nincs Premium a fiókon, vagy a fiók nincs az app engedélyezett felhasználói között (User Management).', { status });
      return new AppError('Ehhez a playlisthez nincs hozzáférésed. Ha a playlist a tiéd, akkor a fiókod hiányzik az app engedélyezett felhasználói közül, vagy az app tulajdonosának nincs Premiuma.', { status });
    }
    if (status === 404) {
      if (isPlayer) return new AppError(TXT.noDevice, { status, code: 'NO_DEVICE' });
      return new AppError('Nem találom ezt a playlistet. Ellenőrizd a linket. Privát playlist csak a saját fiókoddal nyitható meg, a Spotify saját szerkesztésű listái pedig nem használhatók.', { status });
    }
    if (status >= 500) return new AppError('A Spotify most hibát jelez. Próbáld újra kicsit később.', { status });
    return new AppError(`Váratlan hiba a Spotifytól (${status}). Próbáld újra.`, { status });
  }

  async function timedFetch(url, options) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try { return await fetch(url, { ...options, signal: ctl.signal }); }
    catch { throw new AppError(TXT.network, { code: 'NETWORK' }); }
    finally { clearTimeout(t); }
  }

  // ---------- Belépés (Authorization Code + PKCE) ----------
  const configId = String((window.IDOVONAL_CONFIG || {}).clientId || '').trim();
  const clientId = () => configId || store.get('clientId', '');
  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
  const loggedIn = () => !!store.get('token', null);

  function base64url(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  const randomString = (n) => base64url(crypto.getRandomValues(new Uint8Array(n)));

  async function login() {
    if (!configId) {
      const typed = $('clientId').value.trim();
      if (!/^[0-9a-f]{32}$/i.test(typed)) throw new AppError('A Client ID 32 karakter hosszú, számokból és a–f betűkből áll. Másold ki újra a Spotify fejlesztői felületéről.');
      store.set('clientId', typed);
    }
    if (!window.isSecureContext || !crypto.subtle) throw new AppError('A belépéshez HTTPS-cím kell. Helyi teszthez a http://127.0.0.1 címet használd, ne a localhostot.');
    if (location.hostname === 'localhost') throw new AppError('A Spotify nem fogadja el a localhost címet. Nyisd meg az oldalt a http://127.0.0.1 címen, ugyanezzel a portszámmal.');
    const verifier = randomString(64);
    const state = randomString(16);
    if (!store.set('pkce', { verifier, state, redirect: redirectUri() })) throw new AppError('A böngésző nem engedi az adatok mentését. Ne privát (inkognitó) lapon nyisd meg az oldalt.');
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    location.assign(`${ACCOUNTS}/authorize?` + new URLSearchParams({
      client_id: clientId(),
      response_type: 'code',
      redirect_uri: redirectUri(),
      scope: SCOPES,
      state,
      code_challenge_method: 'S256',
      code_challenge: base64url(hash)
    }));
  }

  async function tokenRequest(params) {
    const r = await timedFetch(`${ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId(), ...params })
    });
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.access_token) {
      const old = store.get('token', null);
      store.set('token', {
        access: body.access_token,
        refresh: body.refresh_token || (old && old.refresh),
        expires: Date.now() + (body.expires_in || 3600) * 1000
      });
      return;
    }
    if (body.error === 'invalid_grant') {
      store.del('token');
      throw new AppError(TXT.relogin, { status: 401, code: 'AUTH' });
    }
    if (body.error === 'invalid_client') throw new AppError('A Spotify nem ismeri ezt a Client ID-t. Ellenőrizd a Beállításban.', { code: 'CLIENT' });
    if (r.status === 429) throw limitError(Number(r.headers.get('Retry-After')) || 0, false);
    throw new AppError('A Spotify belépési szolgáltatása most nem válaszol jól. Próbáld újra kicsit később.', { status: r.status });
  }

  let refreshing = null;
  function refreshToken() {
    refreshing = refreshing || (async () => {
      const t = store.get('token', null);
      if (!t || !t.refresh) {
        store.del('token');
        throw new AppError(TXT.relogin, { status: 401, code: 'AUTH' });
      }
      await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh });
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function accessToken() {
    const t = store.get('token', null);
    if (!t) throw new AppError(TXT.relogin, { status: 401, code: 'AUTH' });
    if (t.expires - Date.now() < 60000) await refreshToken();
    return store.get('token', {}).access;
  }

  async function handleCallback() {
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return;
    history.replaceState(null, '', redirectUri()); // a kód ne maradjon a címsorban
    const saved = store.get('pkce', null);
    if (!saved || saved.state !== q.get('state')) {
      if (loggedIn()) return; // például egy régi, visszalépéssel újra megnyitott cím
      throw new AppError(TXT.otherBrowser);
    }
    store.del('pkce');
    if (q.has('error')) {
      throw new AppError(q.get('error') === 'access_denied'
        ? 'A belépést megszakítottad. A játékhoz el kell fogadnod a kért engedélyeket.'
        : 'A Spotify hibával küldött vissza. Próbáld újra a belépést.');
    }
    await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: saved.redirect, code_verifier: saved.verifier });
    store.set('loginOk', { browser: browserName(), time: Date.now() });
  }

  // ---------- Web API ----------
  const blocked = {}; // végpontonként: meddig nem kérdezhetünk (429)

  async function api(method, path, body) {
    const url = path.startsWith('https://') ? path : API + path;
    if (!url.startsWith(API + '/')) throw new AppError('Váratlan válasz érkezett a Spotifytól.');
    const key = method + ' ' + new URL(url).pathname;
    const repeatable = method === 'GET' || path.includes('/pause');
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const b = blocked[key];
      if (b && b.until > Date.now()) throw limitError((b.until - Date.now()) / 1000, b.quota);
      const token = await accessToken();
      let r;
      try {
        r = await timedFetch(url, {
          method,
          headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined
        });
      } catch (e) {
        if (repeatable && attempt < 2) { await sleep(700 * (attempt + 1)); continue; }
        throw e;
      }
      const text = await r.text().catch(() => '');
      if (r.ok) { try { return JSON.parse(text); } catch { return null; } }
      if (r.status === 401) {
        if (!renewed) {
          renewed = true;
          if (store.get('token', {}).access === token) await refreshToken();
          continue;
        }
        store.del('token');
        throw new AppError(TXT.relogin, { status: 401, code: 'AUTH' });
      }
      if (r.status === 429) {
        const wait = Number(r.headers.get('Retry-After')) || 0;
        const quota = text.includes('QUOTA_EXCEEDED');
        if (!quota && wait <= 5 && attempt < 3) { await sleep((wait || 1) * 1000); continue; }
        blocked[key] = { until: Date.now() + (wait || (quota ? 60 : 5)) * 1000, quota };
        throw limitError(wait, quota);
      }
      if (r.status >= 500 && repeatable && attempt < 2) { await sleep(700 * (attempt + 1)); continue; }
      throw httpError(r.status, text, url);
    }
  }

  // ---------- Playlist ----------
  function parsePlaylist(input) {
    const s = input.trim();
    const m = s.match(/playlist[/:]([A-Za-z0-9]{22})(?![A-Za-z0-9])/) || s.match(/^([A-Za-z0-9]{22})$/);
    if (m) return m[1];
    if (/spotify\.link|spotify\.app\.link/i.test(s)) throw new AppError('Ez rövidített link, ebből nem olvasható ki a playlist. Nyisd meg a böngészőben, és az ott megjelenő open.spotify.com/playlist/… címet másold ide.');
    throw new AppError('Ez nem playlist link. A Spotifyban: playlist → … → Megosztás → Link másolása.');
  }

  async function loadPlaylist(id, onProgress) {
    const fields = 'next,total,items(is_local,item(id,uri,name,type,duration_ms,is_local,is_playable,artists(name),album(name,album_type,release_date)))';
    const base = `/playlists/${id}/items?limit=100`;
    let page = await api('GET', `${base}&fields=${encodeURIComponent(fields)}`);
    // Ha a mezőszűrő nem adná vissza a számokat, szűrő nélkül kérjük.
    if (page && page.total > 0 && !(page.items || []).some((x) => x && x.item)) page = await api('GET', base);
    const seen = new Set();
    const tracks = [];
    let count = 0;
    while (page) {
      for (const entry of page.items || []) {
        count++;
        const t = entry && (entry.item || entry.track);
        if (!t || entry.is_local || t.is_local || t.type !== 'track' || !t.id || t.is_playable === false || !(t.duration_ms > 0) || seen.has(t.id)) continue;
        seen.add(t.id);
        const album = t.album || {};
        tracks.push({
          id: t.id,
          uri: t.uri,
          name: t.name || '',
          artist: (t.artists || []).map((a) => a.name).filter(Boolean).join(', '),
          ms: t.duration_ms,
          year: (String(album.release_date || '').match(/^[1-9]\d{3}/) || [''])[0],
          album: album.name || '',
          kind: album.album_type || ''
        });
      }
      onProgress(count, page.total || count);
      page = page.next ? await api('GET', page.next) : null;
    }
    if (!count) throw new AppError('Ez a playlist üres. Tegyél bele számokat a Spotifyban, majd töltsd be újra.');
    if (!tracks.length) throw new AppError('Ebben a playlistben nincs lejátszható szám (csak podcast, helyi fájl vagy nálad nem elérhető tétel van benne).');
    return tracks;
  }

  // ---------- Játéklogika ----------
  // Visszaadja, honnan és mennyi ideig szóljon a szám.
  function pickClip(ms, previousPos) {
    const inner = ms - 2 * EDGE_MS;
    if (inner < 10000) return { pos: 0, len: Math.min(CLIP_MS, ms) };      // nagyon rövid szám: az elejétől
    if (inner <= CLIP_MS) return { pos: EDGE_MS, len: inner };             // rövid szám: a közepe, 30 mp-nél rövidebben
    let max = ms - EDGE_MS - CLIP_MS;
    // Ha a zene tovább szól, maradjon a részlet után is legalább egy perc a számból, ha elég hosszú.
    if (keepPlaying() && ms - CLIP_MS - AFTER_MS >= EDGE_MS + 15000) max = ms - CLIP_MS - AFTER_MS;
    const random = () => EDGE_MS + Math.floor(Math.random() * (max - EDGE_MS + 1));
    let pos = random();
    if (previousPos !== undefined) {
      // A másik részlet legyen érezhetően más, ha a szám hossza engedi.
      const gap = Math.min(15000, (max - EDGE_MS) / 2);
      for (let i = 0; i < 50 && Math.abs(pos - previousPos) < gap; i++) pos = random();
    }
    return { pos, len: CLIP_MS };
  }

  let playlist = store.get('playlist', null); // { id, tracks }
  let round = store.get('round', null);       // { track, pos, len, startedAt, playing, revealed }
  let device = store.get('device', null);     // { id, name, type, chosen } – chosen: a felhasználó koppintással választotta
  let busy = '';                              // '' | 'start' | 'stop'
  let stopFailed = false;
  let view = 'setup';
  const saveRound = () => store.set('round', round);
  const keepPlaying = () => store.get('keepPlaying', false) === true;
  // after: letelt a részlet, de a zene a beállítás miatt tovább szól
  const sounding = () => !!(round && (round.playing || round.after));

  const playedIds = () => (playlist ? store.get('played.' + playlist.id, []) : []);
  function remainingTracks() {
    const played = new Set(playedIds());
    return playlist ? playlist.tracks.filter((t) => !played.has(t.id)) : [];
  }

  async function fetchDevices() {
    const r = await api('GET', '/me/player/devices');
    return ((r && r.devices) || []).filter((d) => d.id);
  }
  function chooseDevice(d, chosen) {
    device = { id: d.id, name: d.name, type: d.type, chosen: !!chosen };
    store.set('device', device);
  }

  async function sendPlay(track, pos) {
    if (loadingDevices) await loadingDevices; // visszatéréskor épp most derül ki, melyik eszköz az aktív
    if (!device) throw new AppError(TXT.noDevice, { status: 404, code: 'NO_DEVICE' });
    const go = () => api('PUT', '/me/player/play?device_id=' + encodeURIComponent(device.id), { uris: [track.uri], position_ms: pos });
    try { await go(); }
    catch (e) {
      if (e.status === 404) {
        // Az eszköz azonosítója változhat: név szerint újra megkeressük, és egyszer újrapróbáljuk.
        const list = await fetchDevices();
        const same = list.find((d) => d.id === device.id) || list.find((d) => d.name === device.name && d.type === device.type);
        if (!same) throw e;
        chooseDevice(same, device.chosen);
        await go();
        return;
      }
      // Bizonytalan kimenetel: lehet, hogy elindult a zene, ezért megpróbáljuk leállítani.
      if (e.code === 'NETWORK' || e.status >= 500) sendPause().catch(() => {});
      throw e;
    }
  }

  // Az iPhone-os Spotify figyelmen kívül hagyhatja az indításkor küldött kezdőpontot, ezért külön is odatekerünk.
  const SEEK_TOLERANCE_MS = 5000;
  const isPhone = () => !!device && /^(smartphone|tablet)$/i.test(device.type || '');
  const sendSeek = (pos) => api('PUT', `/me/player/seek?position_ms=${Math.round(pos)}&device_id=${encodeURIComponent(device.id)}`);
  const offPosition = (state, r) => Math.abs((state.progress_ms || 0) - (r.pos + Date.now() - r.startedAt)) > SEEK_TOLERANCE_MS;

  // Megvárja, hogy tényleg az új szám szóljon (tekerni csak azután lehet), majd a kezdőpontra ugrik.
  async function moveToStart(r) {
    if (!r.pos) return;
    try {
      for (let i = 0; i < 8; i++) {
        await sleep(i ? 400 : 250);
        const state = await api('GET', '/me/player');
        const item = state && state.item;
        if (!item || !state.is_playing) continue;
        // A Spotify néha a szám egy másik kiadását játssza le, ezért a végén a cím egyezése is elég.
        const same = item.uri === r.track.uri || (item.linked_from && item.linked_from.uri === r.track.uri) || item.name === r.track.name;
        if (!same) continue;
        if (isPhone() || offPosition(state, r)) {
          await sendSeek(r.pos);
          r.startedAt = Date.now();
        }
        return;
      }
    } catch (e) {
      if (e.code === 'AUTH') throw e; // más hibánál a zene szól, a későbbi ellenőrzés még javíthat rajta
    }
  }

  // Lejátszás közben ellenőrzi, hogy jó helyen szól-e a szám, és ha nem, újra odateker.
  async function checkPosition(r) {
    if (!r.pos) return;
    const current = () => round === r && r.playing && !busy && !document.hidden;
    for (let i = 0; i < 3; i++) {
      await sleep(1500);
      if (!current()) return;
      try {
        const state = await api('GET', '/me/player');
        if (!current()) return;
        if (!state || !state.is_playing || !offPosition(state, r)) return;
        if (i === 2) break;
        await sendSeek(r.pos);
        if (!current()) return;
        r.startedAt = Date.now();
        saveRound();
      } catch { return; }
    }
    showMessage('Ez az eszköz nem engedi, hogy a szám közepére ugorjak, ezért az elejétől szól.', true);
  }

  async function sendPause() {
    try {
      await api('PUT', '/me/player/pause' + (device ? '?device_id=' + encodeURIComponent(device.id) : ''));
      return;
    } catch (e) {
      if (e.status !== 403 && e.status !== 404) throw e;
    }
    // A Spotify hibát ad akkor is, ha már áll a zene. Megnézzük, tényleg szól-e még.
    const state = await api('GET', '/me/player');
    if (state && state.is_playing) await api('PUT', '/me/player/pause');
  }

  async function startClip(track, clip, isNew) {
    if (busy) return;
    busy = 'start';
    hideMessage();
    keepAwake(true); // még a gombnyomáson belül kérjük
    render();
    const asked = Date.now();
    try {
      await sendPlay(track, clip.pos);
      const now = Date.now();
      round = { track, pos: clip.pos, len: clip.len, startedAt: now - asked > 5000 ? asked : now, playing: true, revealed: isNew ? false : round.revealed };
      stopFailed = false;
      $('editBox').hidden = true;
      saveRound();
      if (isNew) store.set('played.' + playlist.id, [...playedIds(), track.id]);
      await moveToStart(round);
      saveRound();
      checkPosition(round);
    } catch (e) {
      showError(e);
    } finally {
      busy = '';
      if (!round || !round.playing) keepAwake(false);
      render();
    }
  }

  async function stopClip(auto) {
    if (busy || !round) return;
    busy = 'stop';
    const late = auto && Date.now() - round.startedAt - round.len > 3000;
    render();
    try {
      await sendPause();
      stopFailed = false;
      if (late) showMessage('Amíg nem ez az oldal volt előtérben, letelt az idő. A zenét most leállítottam.', true);
    } catch (e) {
      stopFailed = true;
      showMessage('Nem sikerült leállítani a zenét. Nyomd meg újra a Stopot, vagy állítsd le a Spotify appban. ' + e.message);
    } finally {
      round.playing = round.after = false;
      saveRound();
      busy = '';
      keepAwake(false);
      render();
    }
  }

  function nextTrack() {
    const pool = remainingTracks();
    if (!pool.length) {
      showMessage('Minden szám elhangzott ebből a playlistből. Az „Új játék” gombbal kezdheted elölről.', true);
      return;
    }
    const track = pool[Math.floor(Math.random() * pool.length)];
    return startClip(track, pickClip(track.ms), true);
  }

  function otherClip() {
    const clip = pickClip(round.track.ms, round.pos);
    const same = clip.pos === round.pos;
    const p = startClip(round.track, clip, false);
    if (same) showMessage('Ez a szám túl rövid ahhoz, hogy másik részlet is legyen belőle.', true);
    return p;
  }

  // Az időzítés a kezdés időpontjából számol, így háttérből visszatérve is pontos.
  function tick() {
    if (!round || !round.playing) return;
    if (!busy && Date.now() - round.startedAt >= round.len) {
      if (!keepPlaying()) { stopClip(true); return; }
      round.playing = false;
      round.after = true;
      saveRound();
      keepAwake(false);
      render();
      return;
    }
    renderTimer();
  }
  setInterval(tick, 200);

  function onReturn() {
    if (document.hidden) {
      if (wakeTest) endWakeTest(false);
      return;
    }
    tick();
    if (awakeWanted) keepAwake(true);
    // Lehet, hogy közben a Spotify appban másik eszközön indult zene.
    if (loggedIn() && playlist && !busy && !(round && round.playing)) refreshDevices(true);
  }
  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('pageshow', onReturn);

  // ---------- Kijelző ébren tartása ----------
  let wakeLock = null;
  let awakeWanted = false;
  let wakeFailed = !('wakeLock' in navigator);
  let wakeWarnClosed = false;

  async function keepAwake(on) {
    awakeWanted = on;
    if (!on) {
      if (wakeLock) wakeLock.release().catch(() => {});
      wakeLock = null;
      return;
    }
    if (!('wakeLock' in navigator) || (wakeLock && !wakeLock.released)) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      wakeFailed = false;
      if (!awakeWanted || (wakeLock && !wakeLock.released)) lock.release().catch(() => {});
      else wakeLock = lock;
    } catch {
      if (!document.hidden) wakeFailed = true;
    }
    renderWakeWarning();
  }

  function renderWakeWarning() {
    $('wakeWarn').hidden = wakeWarnClosed || !(wakeFailed || store.get('wakeTest', '') === 'bad');
  }

  let wakeTest = null;
  async function startWakeTest() {
    if (wakeTest) { stopWakeTimer(); keepAwake(false); $('wakeTestOut').textContent = 'Teszt megszakítva.'; return; }
    if (sounding()) await stopClip(false);
    await keepAwake(true);
    if (wakeFailed) {
      keepAwake(false);
      $('wakeTestOut').textContent = '❌ Ebben a böngészőben a Wake Lock most nem érhető el. Kapcsold ki az automatikus zárolást. (Alacsony energiaszintű módban is letiltja az iPhone.)';
      store.set('wakeTest', 'bad');
      renderWakeWarning(); renderDiag();
      return;
    }
    const started = Date.now();
    let last = started;
    $('wakeTestBtn').textContent = 'Teszt megszakítása';
    wakeTest = setInterval(() => {
      const now = Date.now();
      if (now - last > 5000) { endWakeTest(false); return; }
      last = now;
      const left = WAKE_TEST_S - Math.floor((now - started) / 1000);
      if (left <= 0) endWakeTest(true);
      else $('wakeTestOut').textContent = `Ne érj a képernyőhöz… ${left} mp`;
    }, 1000);
  }
  function stopWakeTimer() {
    clearInterval(wakeTest);
    wakeTest = null;
    $('wakeTestBtn').textContent = 'Kijelzőteszt indítása';
  }
  function endWakeTest(ok) {
    stopWakeTimer();
    keepAwake(false);
    store.set('wakeTest', ok ? 'ok' : 'bad');
    wakeWarnClosed = false;
    $('wakeTestOut').textContent = ok
      ? `✅ A kijelző ${WAKE_TEST_S} másodpercig égve maradt. Az eredmény akkor érvényes, ha az automatikus zárolás 30 másodpercen állt.`
      : '❌ A kijelző elaludt, vagy kiléptél az oldalról. Ha magától aludt el, kapcsold ki az automatikus zárolást. Ha te léptél ki, ismételd meg a tesztet.';
    renderWakeWarning();
    renderDiag();
  }

  function browserName() {
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const name = /CriOS|Chrome/.test(ua) && !/Edg/.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Edg/.test(ua) ? 'Edge' : /Safari/.test(ua) ? 'Safari' : 'ismeretlen böngésző';
    return (ios ? 'iOS ' : '') + name;
  }

  function renderDiag() {
    const login_ = store.get('loginOk', null);
    const test = store.get('wakeTest', '');
    const rows = [
      ['Böngésző', browserName()],
      ['Spotify-belépés visszairányítása', login_ ? `✅ Sikerült (${login_.browser}, ${new Date(login_.time).toLocaleString('hu-HU')})` : 'Még nem volt sikeres belépés ebben a böngészőben'],
      ['Wake Lock', 'wakeLock' in navigator ? 'A böngésző ismeri' : '❌ Nem elérhető: kapcsold ki az automatikus zárolást'],
      ['Kijelzőteszt', test === 'ok' ? '✅ Égve maradt' : test === 'bad' ? '❌ Nem sikerült' : 'Még nem futott']
    ];
    $('diag').replaceChildren(...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v;
      return [dt, dd];
    }));
  }

  // ---------- Felület ----------
  function showMessage(text, info = false, deviceHelp = false) {
    $('msgText').textContent = text;
    $('msgDevice').hidden = !deviceHelp;
    $('msg').classList.toggle('info', info);
    $('msg').hidden = false;
    window.scrollTo(0, 0);
  }
  function hideMessage() { $('msg').hidden = true; }
  function showError(e) {
    showMessage(e instanceof AppError ? e.message : 'Váratlan hiba történt. Töltsd újra az oldalt.', false, e.code === 'NO_DEVICE');
    if (e.code === 'AUTH') show('setup');
  }

  function show(name) {
    view = name;
    render();
    if (name === 'setup' && loggedIn()) refreshDevices();
  }

  function renderTimer() {
    const playing = !!(round && round.playing);
    let left = 0;
    if (playing) left = Math.max(0, round.len - (Date.now() - round.startedAt));
    $('counter').textContent = busy === 'start' ? '…' : playing ? String(Math.ceil(left / 1000)) : '♪';
    $('stageText').textContent = busy === 'start' ? 'Indítás…'
      : playing ? 'Szól a zene'
      : round ? 'Melyik évből való?' : 'Nyomd meg a „Következő szám” gombot';
    $('barFill').style.transform = `scaleX(${playing && busy !== 'start' ? left / round.len : 0})`;
  }

  function yearOf(track) { return store.get('years', {})[track.id] || track.year; }

  function render() {
    const logged = loggedIn();
    const ready = logged && !!playlist && !!device;
    if (view === 'game' && !ready) view = 'setup';
    $('setup').hidden = view !== 'setup';
    $('game').hidden = view !== 'game';
    $('navBtn').hidden = view !== 'game';

    $('loginBox').hidden = logged;
    $('loggedBox').hidden = !logged;
    $('clientBox').hidden = !!configId;
    $('playlistCard').hidden = $('deviceCard').hidden = $('startBtn').hidden = !logged;
    $('startBtn').disabled = !ready;

    // Felfedés előtt a válasz a lap szerkezetébe sem kerül be.
    const reveal = !!(round && round.revealed && busy !== 'start');
    $('answer').hidden = !reveal;
    $('hiddenView').hidden = reveal;
    if (reveal) {
      const t = round.track;
      const fixed = store.get('years', {})[t.id];
      $('year').textContent = yearOf(t) || '????';
      $('artist').textContent = t.artist || 'Ismeretlen előadó';
      $('title').textContent = t.name;
      $('spotifyLink').href = 'https://open.spotify.com/track/' + encodeURIComponent(t.id);
      const suspicious = t.kind === 'compilation' || /remaster|deluxe|anniversary|best of|greatest|\blive\b/i.test(t.name + ' ' + t.album);
      $('yearHint').textContent = fixed ? `Javított évszám. A Spotify szerint: ${t.year || 'nincs adat'}.`
        : !t.year ? 'A Spotifynál nincs évszám ehhez a számhoz.'
        : suspicious ? 'Válogatás vagy újrakiadás lehet, az évszám eltérhet az eredetitől.' : '';
    } else {
      for (const id of ['year', 'artist', 'title', 'yearHint']) $(id).textContent = '';
      $('spotifyLink').removeAttribute('href');
      $('yearInput').value = '';
    }

    const playing = !!(round && round.playing);
    $('nextBtn').disabled = !!busy;
    $('againBtn').disabled = $('otherBtn').disabled = !!busy || !round;
    $('revealBtn').disabled = busy === 'start' || !round || round.revealed;
    $('revealBtn').hidden = reveal;
    $('stopBtn').disabled = !!busy || !(sounding() || stopFailed);
    $('newBtn').disabled = !!busy;
    if (playlist) $('progress').textContent = `Elhangzott: ${playlist.tracks.length - remainingTracks().length} / ${playlist.tracks.length}`;
    if (device) $('deviceBtn').textContent = 'Itt szól: ' + device.name;
    renderTimer();
    renderWakeWarning();
    renderDiag();
  }

  function renderDevices(list) {
    $('devices').replaceChildren(...list.map((d) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = d.name + (d.is_restricted ? ' (nem vezérelhető)' : '');
      b.disabled = !!d.is_restricted;
      b.setAttribute('aria-pressed', String(!!device && device.id === d.id));
      b.addEventListener('click', () => { chooseDevice(d, true); renderDevices(list); render(); });
      return b;
    }));
    const missing = device && !list.some((d) => d.id === device.id);
    $('deviceInfo').textContent = !list.length ? TXT.noDevice
      : !device ? 'Válaszd ki, hol szóljon a zene.'
      : missing ? `A kiválasztott eszköz (${device.name}) most nem látszik. Indíts el rajta egy számot a Spotify appban, majd „Frissítés”, vagy válassz másikat.`
      : `Kiválasztva: ${device.name}`;
  }

  let loadingDevices = null;
  function refreshDevices(quiet) {
    loadingDevices = loadingDevices || findDevices(quiet === true).finally(() => { loadingDevices = null; });
    return loadingDevices;
  }
  async function findDevices(quiet) {
    $('devicesBtn').disabled = $('msgRefresh').disabled = true;
    $('deviceInfo').textContent = 'Eszközök keresése…';
    try {
      const list = await fetchDevices();
      const usable = list.filter((d) => !d.is_restricted);
      const same = device && (usable.find((d) => d.id === device.id) || usable.find((d) => d.name === device.name && d.type === device.type));
      const active = usable.find((d) => d.is_active);
      // A koppintással választott eszköz marad. Különben az számít, amelyiken a Spotify épp aktív.
      const chosen = !!(device && device.chosen);
      const pick = chosen ? same : active || same || (!device && usable.length === 1 ? usable[0] : null);
      if (pick) chooseDevice(pick, chosen);
      renderDevices(list);
      if (usable.length && !$('msgDevice').hidden) hideMessage();
      return usable.length > 0;
    } catch (e) {
      $('deviceInfo').textContent = '';
      if (!quiet || e.code === 'AUTH') showError(e);
      return false;
    } finally {
      $('devicesBtn').disabled = $('msgRefresh').disabled = false;
      render();
    }
  }

  function playlistInfo() {
    $('playlistInfo').textContent = playlist ? `Betöltve: ${playlist.tracks.length} szám. Ha változott a playlist, töltsd be újra.` : '';
  }

  const on = (id, fn) => $(id).addEventListener('click', async () => {
    try { await fn(); } catch (e) { showError(e); render(); }
  });

  on('navBtn', () => show('setup'));
  on('deviceBtn', () => { show('setup'); $('deviceCard').scrollIntoView(); });
  on('msgClose', hideMessage);
  on('wakeClose', () => { wakeWarnClosed = true; renderWakeWarning(); });
  on('msgRefresh', () => refreshDevices());
  on('devicesBtn', () => refreshDevices());
  on('loginBtn', async () => { hideMessage(); await login(); });
  on('logoutBtn', async () => {
    if (sounding()) await stopClip(false);
    store.del('token', 'pkce', 'playlist', 'round', 'device', 'playlistLink');
    playlist = round = device = null;
    stopFailed = false;
    $('playlist').value = '';
    $('devices').replaceChildren();
    hideMessage(); playlistInfo(); render();
  });
  on('copyUri', async () => {
    try { await navigator.clipboard.writeText(redirectUri()); $('copyUri').textContent = 'Kimásolva'; }
    catch { $('copyUri').textContent = 'Jelöld ki és másold kézzel'; }
  });
  on('loadBtn', async () => {
    hideMessage();
    const link = $('playlist').value;
    const id = parsePlaylist(link);
    $('loadBtn').disabled = true;
    $('playlistInfo').textContent = 'Betöltés…';
    try {
      const tracks = await loadPlaylist(id, (n, total) => { $('playlistInfo').textContent = `Betöltés… ${n} / ${total}`; });
      if (playlist && playlist.id !== id) {
        if (sounding()) await stopClip(false);
        round = null;
        store.del('round');
      }
      playlist = { id, tracks };
      store.set('playlistLink', link.trim());
      if (!store.set('playlist', playlist)) showMessage('A lista betöltődött, de a böngésző nem tudta elmenteni. Újratöltés után újra be kell tölteni.', true);
    } finally {
      $('loadBtn').disabled = false;
      playlistInfo();
      render();
    }
  });
  on('startBtn', () => { hideMessage(); show('game'); });
  on('nextBtn', nextTrack);
  on('againBtn', () => startClip(round.track, { pos: round.pos, len: round.len }, false));
  on('otherBtn', otherClip);
  on('stopBtn', () => stopClip(false));
  on('revealBtn', () => { round.revealed = true; $('editBox').hidden = true; saveRound(); render(); });
  on('newBtn', async () => {
    if (!window.confirm('Új játékot kezdesz? Minden szám újra sorra kerülhet. Az évszámjavítások megmaradnak.')) return;
    if (sounding()) await stopClip(false);
    store.del('played.' + playlist.id, 'round');
    round = null;
    hideMessage(); render();
  });
  on('editBtn', () => {
    $('editBox').hidden = !$('editBox').hidden;
    $('yearInput').value = yearOf(round.track) || '';
    if (!$('editBox').hidden) $('yearInput').focus();
  });
  function saveYear(value) {
    const years = store.get('years', {});
    if (value) years[round.track.id] = value; else delete years[round.track.id];
    if (!store.set('years', years)) throw new AppError('Nem sikerült elmenteni a javítást: a böngésző nem enged több adatot tárolni.');
    $('editBox').hidden = true;
    hideMessage(); render();
  }
  on('yearSave', () => {
    const v = $('yearInput').value.trim();
    if (!/^\d{4}$/.test(v) || +v < 1000 || +v > new Date().getFullYear() + 1) throw new AppError('Négyjegyű évszámot írj be, például 1984.');
    saveYear(v);
  });
  on('yearReset', () => saveYear(''));
  on('wakeTestBtn', startWakeTest);
  $('keepPlaying').addEventListener('change', (e) => store.set('keepPlaying', e.target.checked));

  // ---------- Indulás ----------
  (async () => {
    $('redirectUri').textContent = redirectUri();
    $('clientId').value = store.get('clientId', '');
    $('playlist').value = store.get('playlistLink', '');
    $('keepPlaying').checked = keepPlaying();
    playlistInfo();
    // Újratöltéskor a még futó részletet folytatjuk vagy leállítjuk, a nagyon régit elengedjük.
    if (sounding() && Date.now() - round.startedAt > STALE_MS) { round.playing = round.after = false; saveRound(); }
    if (round && round.playing) keepAwake(true);
    render();
    try { await handleCallback(); } catch (e) { showError(e); }
    show(loggedIn() && playlist && device ? 'game' : 'setup');
    if (view === 'game' && !(round && round.playing)) refreshDevices(true);
  })();
})();
