import './trip'; // registers the background location task at module scope
import { useEffect, useRef, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, Alert, AppState, Linking, PermissionsAndroid, Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { requestRecordingPermissionsAsync } from 'expo-audio';
import {
  WEB_URL, getAuth, getSession, setSession, startTracking, stopTracking, removeMe,
  onPosition, startVoice, stopVoice, setWebUid,
} from './trip';

export default function App() {
  const web = useRef(null);
  const [uid, setUid] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    getAuth().then(a => setUid(a.uid)).catch(() => setErr('อุ๊ย ต่อเน็ตไม่ติด เช็กเน็ตแล้วลองใหม่น้า'));
  }, []);

  // forward native GPS fixes to the page so "me" moves on the map
  useEffect(() => onPosition(loc => {
    const c = loc.coords;
    const js = `window.twNativePos && window.twNativePos(${c.latitude},${c.longitude},${Math.round(c.accuracy || 0)}); true;`;
    web.current?.injectJavaScript(js);
  }), []);

  // resume tracking + voice after an app restart if a room was active
  useEffect(() => {
    if (!uid) return;
    getSession().then(s => { if (s?.room) { startTracking(s.room).catch(() => {}); startVoice(s.room); } });
    const sub = AppState.addEventListener('change', st => {
      web.current?.injectJavaScript(`window.twNativeActive && window.twNativeActive(${st === 'active'}); true;`);
    });
    return () => sub.remove();
  }, [uid]);

  async function onMessage(e) {
    let m;
    try { m = JSON.parse(e.nativeEvent.data); } catch { return; }
    if (m.type === 'join' && /^[A-Z0-9]{4,12}$/.test(m.room)) {
      await setSession({ room: m.room, name: String(m.name || '').slice(0, 16), color: m.color });
      requestRecordingPermissionsAsync().catch(() => {});
      const mode = await startTracking(m.room).catch(() => 'error');
      startVoice(m.room);
      if (mode === 'denied') Alert.alert('ยังไม่ได้ให้สิทธิ์ตำแหน่งเลย', 'เปิดสิทธิ์ตำแหน่งในตั้งค่าหน่อยน้า แก๊งจะได้เห็นเรา', [{ text: 'ไว้ก่อน' }, { text: 'ไปตั้งค่า', onPress: () => Linking.openSettings() }]);
      else if (mode === 'foreground') Alert.alert('ตอนนี้แก๊งจะเห็นเราแค่ตอนเปิดแอปนะ', Platform.OS === 'ios' ? 'อยากให้แก๊งเห็นแม้ล็อกจอ ไปตั้งตำแหน่งเป็น "ตลอดเวลา" ในตั้งค่าน้า' : 'อยากให้แก๊งเห็นแม้ล็อกจอ ไปเลือก "อนุญาตตลอดเวลา" ในตั้งค่าตำแหน่งของแอปน้า', [{ text: 'ไว้ทีหลัง' }, { text: 'ไปตั้งค่า', onPress: () => Linking.openSettings() }]);
    } else if (m.type === 'leave') {
      const s = await getSession();
      await stopTracking(); stopVoice();
      if (s?.room) await removeMe(s.room);
      await setSession(null);
    } else if (m.type === 'camera') {
      let ok = true;
      if (Platform.OS === 'android') {
        try { ok = (await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA)) === PermissionsAndroid.RESULTS.GRANTED; } catch { ok = false; }
      }
      web.current?.injectJavaScript(`window.twCameraOk && window.twCameraOk(${ok}); true;`);
    } else if (m.type === 'uid' && typeof m.uid === 'string') {
      setWebUid(m.uid);
    } else if (m.type === 'share' && typeof m.url === 'string' && m.url.startsWith('https://')) {
      Share.share({ message: `${m.text || 'มาเข้าแก๊ง Trip Walkies กัน!'}\n${m.url}` }).catch(() => {});
    } else if (m.type === 'open' && typeof m.url === 'string' && m.url.startsWith('https://')) {
      Linking.openURL(m.url).catch(() => {});
    }
  }

  if (err) return (
    <View style={s.center}><Text style={s.msg}>{err}</Text>
      <Pressable style={s.btn} onPress={() => { setErr(null); getAuth().then(a => setUid(a.uid)).catch(() => setErr('ยังไม่ติดเลย ลองอีกทีน้า')); }}><Text style={s.btnT}>ลองอีกที</Text></Pressable>
    </View>
  );
  if (!uid) return <View style={s.center}><ActivityIndicator color="#ff7a59" size="large" /></View>;

  return (
    <View style={s.root}>
      <StatusBar style="light" />
      <WebView
        ref={web}
        source={{ uri: `${WEB_URL}?native=1&nuid=${encodeURIComponent(uid)}` }}
        onMessage={onMessage}
        javaScriptEnabled
        domStorageEnabled
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        mediaCapturePermissionGrantType="grant"
        geolocationEnabled={false}
        setSupportMultipleWindows={false}
        allowsBackForwardNavigationGestures={false}
        pullToRefreshEnabled={false}
        onShouldStartLoadWithRequest={req => {
          if (req.url.startsWith(WEB_URL) || req.url.startsWith('about:') || req.url.startsWith('blob:') || req.url.startsWith('data:')) return true;
          Linking.openURL(req.url).catch(() => {});
          return false;
        }}
        style={s.root}
      />
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0f1720' },
  center: { flex: 1, backgroundColor: '#fff1e8', alignItems: 'center', justifyContent: 'center', padding: 24 },
  msg: { color: '#2b2a33', fontSize: 17, textAlign: 'center', marginBottom: 16 },
  btn: { backgroundColor: '#ff7a59', borderRadius: 14, paddingHorizontal: 22, paddingVertical: 12 },
  btnT: { color: '#fff', fontWeight: '700', fontSize: 16 },
});
