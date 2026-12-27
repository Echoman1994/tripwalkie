// Native side of Trip Walkies: anonymous Firebase auth over REST, background location
// task that writes this phone's position, and a voice poller that plays clips
// while the app is in the background. The map UI itself is the web app in a WebView.
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import { File, Paths } from 'expo-file-system';

export const API_KEY = 'AIzaSyC_VqTdUM39kVJBwyVQwSMaf22svGlZhHU';
export const DB = 'https://tripwalkie-default-rtdb.asia-southeast1.firebasedatabase.app';
export const WEB_URL = 'https://echoman1994.github.io/tripwalkie/';
export const LOC_TASK = 'tripwalkie-location';

/* ---------- auth (REST) ---------- */
let authCache = null; // { uid, idToken, refreshToken, exp }
async function loadAuth() {
  if (authCache) return authCache;
  try { authCache = JSON.parse(await AsyncStorage.getItem('tw_auth')); } catch { authCache = null; }
  return authCache;
}
async function saveAuth(a) { authCache = a; await AsyncStorage.setItem('tw_auth', JSON.stringify(a)); }

export async function getAuth() {
  let a = await loadAuth();
  if (!a) {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ returnSecureToken: true }),
    });
    const j = await r.json();
    if (!j.idToken) throw new Error('signUp failed');
    a = { uid: j.localId, idToken: j.idToken, refreshToken: j.refreshToken, exp: Date.now() + (+j.expiresIn - 120) * 1000 };
    await saveAuth(a);
  } else if (Date.now() > a.exp) {
    const r = await fetch(`https://securetoken.googleapis.com/v1/token?key=${API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(a.refreshToken)}`,
    });
    const j = await r.json();
    if (!j.id_token) { authCache = null; await AsyncStorage.removeItem('tw_auth'); return getAuth(); }
    a = { uid: j.user_id, idToken: j.id_token, refreshToken: j.refresh_token, exp: Date.now() + (+j.expires_in - 120) * 1000 };
    await saveAuth(a);
  }
  return a;
}

async function db(method, path, body) {
  const a = await getAuth();
  const r = await fetch(`${DB}/${path}.json?auth=${a.idToken}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${method} ${path} ${r.status}`);
  return r.json();
}

/* ---------- session (room, name, color) ---------- */
export async function getSession() {
  try { return JSON.parse(await AsyncStorage.getItem('tw_session')); } catch { return null; }
}
export async function setSession(s) {
  if (s) await AsyncStorage.setItem('tw_session', JSON.stringify(s));
  else await AsyncStorage.removeItem('tw_session');
}

/* ---------- location ---------- */
const posListeners = new Set();
export const onPosition = fn => { posListeners.add(fn); return () => posListeners.delete(fn); };
let lastSent = 0;

async function sendPosition(loc) {
  const s = await getSession();
  if (!s || !s.room) return;
  const now = Date.now();
  if (now - lastSent < 4000) return;
  lastSent = now;
  const a = await getAuth();
  const c = loc.coords;
  await db('PUT', `rooms/${s.room}/members/${a.uid}`, {
    id: a.uid, name: s.name, color: s.color,
    lat: +c.latitude.toFixed(6), lng: +c.longitude.toFixed(6),
    acc: Math.round(c.accuracy || 0), t: now, native: true,
  });
}

TaskManager.defineTask(LOC_TASK, async ({ data, error }) => {
  if (error || !data?.locations?.length) return;
  const loc = data.locations[data.locations.length - 1];
  posListeners.forEach(fn => { try { fn(loc); } catch {} });
  try { await sendPosition(loc); } catch (e) { console.warn('send position', e?.message); }
});

export async function startTracking(room) {
  const fg = await Location.requestForegroundPermissionsAsync();
  if (fg.status !== 'granted') return 'denied';
  let bgOk = false;
  try { bgOk = (await Location.requestBackgroundPermissionsAsync()).status === 'granted'; } catch {}
  if (await Location.hasStartedLocationUpdatesAsync(LOC_TASK).catch(() => false)) {
    await Location.stopLocationUpdatesAsync(LOC_TASK).catch(() => {});
  }
  lastSent = 0;
  await Location.startLocationUpdatesAsync(LOC_TASK, {
    accuracy: Location.Accuracy.High,
    distanceInterval: 15,
    timeInterval: 5000,
    activityType: Location.ActivityType.AutomotiveNavigation,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    foregroundService: {
      notificationTitle: 'Trip Walkies กำลังบอกแก๊งว่าเราอยู่ไหน',
      notificationBody: `ห้อง ${room} · แตะเพื่อกลับเข้าแอป`,
      notificationColor: '#FF5A1F',
    },
  });
  return bgOk ? 'background' : 'foreground';
}

export async function stopTracking() {
  if (await Location.hasStartedLocationUpdatesAsync(LOC_TASK).catch(() => false)) {
    await Location.stopLocationUpdatesAsync(LOC_TASK).catch(() => {});
  }
}

export async function removeMe(room) {
  const a = await getAuth();
  await db('DELETE', `rooms/${room}/members/${a.uid}`).catch(() => {});
}

/* ---------- background voice ---------- */
let pollT = null, seen = new Set(), webUid = null, queue = [], playing = false, player = null;
export const setWebUid = uid => { webUid = uid; };

const ext = mime => (/mp4|aac|m4a/.test(mime) ? 'm4a' : /webm/.test(mime) ? 'webm' : /ogg/.test(mime) ? 'ogg' : 'm4a');

async function playNext() {
  const v = queue.shift();
  if (!v) { playing = false; return; }
  playing = true;
  try {
    const f = new File(Paths.cache, `clip-${Date.now()}.${ext(v.mime)}`);
    f.write(v.data, { encoding: 'base64' });
    if (!player) player = createAudioPlayer(null);
    const sub = player.addListener('playbackStatusUpdate', st => {
      if (st.didJustFinish) { sub.remove(); try { f.delete(); } catch {} playNext(); }
    });
    player.replace({ uri: f.uri });
    player.play();
    setTimeout(() => { if (playing) { try { sub.remove(); } catch {} playNext(); } }, (v.ms || 15000) + 4000);
  } catch (e) {
    console.warn('play clip', e?.message);
    playNext();
  }
}

async function pollVoice(room, first) {
  try {
    const list = await db('GET', `rooms/${room}/voice`, undefined).catch(() => null);
    // clips are deleted ~90 s after sending, so this node stays small
    const items = list ? Object.entries(list) : [];
    for (const [k, v] of items) {
      if (seen.has(k)) continue;
      seen.add(k);
      if (first || !v || typeof v.data !== 'string') continue;
      if (v.from === webUid || Date.now() - (v.t || 0) > 60000) continue;
      if (AppState.currentState !== 'active') { queue.push(v); if (!playing) playNext(); }
    }
  } catch {}
}

export async function startVoice(room) {
  stopVoice();
  try {
    await setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: true, interruptionMode: 'duckOthers', allowsRecording: true });
  } catch {}
  seen = new Set();
  await pollVoice(room, true);
  pollT = setInterval(() => pollVoice(room, false), 3000);
}

export function stopVoice() {
  if (pollT) clearInterval(pollT);
  pollT = null; queue = [];
}
