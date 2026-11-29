// =====================================================
// SYNC.JS — simpan data ke akun Google (Firebase) supaya bisa dipakai di perangkat lain
//   - tanpa login: aplikasi tetap jalan seperti biasa (data hanya di perangkat ini)
//   - sudah login: data dikirim ke Firestore (users/<uid akun>) dan diambil di perangkat lain
//   - memakai REST API Firebase (tanpa SDK) supaya ringan dan aplikasi tetap jalan offline
// =====================================================
(function () {
    const FIREBASE = {
        apiKey: "AIzaSyCCeiCPVVzPjeJ7wkJEtWvC0A1h_GKJ9SA",
        projectId: "my-habit-5b829",
    };
    // Web client ID (auto created by Google Service): dipakai login Google di APK
    const GOOGLE_WEB_CLIENT_ID = "916060792654-q1pesh33ffqss9mo69a0jaj9t2aopm2i.apps.googleusercontent.com";
    const KUNCI_SESI = "myhabit_sync_v1";
    // uid akun pemilik data yang sedang ada di perangkat ini (supaya data akun A tidak terkirim ke akun B)
    const KUNCI_PEMILIK = "myhabit_data_owner";
    const urlDokumen = (uid) =>
        `https://firestore.googleapis.com/v1/projects/${FIREBASE.projectId}/databases/(default)/documents/users/${uid}`;

    let sesi = bacaSesi();
    let sedangSync = false;
    let adaPerubahanSaatSync = false;
    let sedangTerapkan = false;
    let timerKirim = null;
    let syncTerakhirDicoba = 0;

    function bacaSesi() {
        try { return JSON.parse(localStorage.getItem(KUNCI_SESI)) || null; } catch (err) { return null; }
    }

    function simpanSesi() {
        if (sesi) localStorage.setItem(KUNCI_SESI, JSON.stringify(sesi));
        else localStorage.removeItem(KUNCI_SESI);
    }

    function pesanError(hasil) {
        const kode = (hasil && hasil.error && (hasil.error.message || hasil.error.status)) || "Unknown error";
        if (/PERMISSION_DENIED/.test(kode)) return "Access denied by the database rules.";
        if (/INVALID_IDP_RESPONSE|INVALID_ID_TOKEN/.test(kode)) return "Google sign-in was rejected. Please try again.";
        return kode;
    }

    function kosongkanDataPerangkat() {
        window.MyHabitData.impor({
            app: "my-habit",
            data: { seq: { habit: 0, todo: 0, note: 0, project: 0 }, habits: [], todos: [], notes: [], projects: [] },
        });
    }

    function dataKosong(data) {
        return !data || (!data.habits.length && !data.todos.length && !data.notes.length && !data.projects.length);
    }

    function namaPerangkat() {
        if (window.pywebview) return "Windows";
        if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) return "Android";
        return "Browser";
    }

    // ---------- 1) ambil ID token Google (cara berbeda tiap platform) ----------
    async function ambilIdTokenGoogle() {
        // EXE: desktop.py membuka browser untuk login, lalu mengembalikan id_token
        if (window.pywebview && window.pywebview.api && window.pywebview.api.google_login) {
            const hasil = await window.pywebview.api.google_login();
            if (!hasil || hasil.error) throw new Error((hasil && hasil.error) || "Sign-in cancelled.");
            return hasil.id_token;
        }
        // APK: pemilih akun Google bawaan HP (plugin @capgo/capacitor-social-login)
        const loginAndroid = pluginLoginAndroid();
        if (loginAndroid) {
            if (!googleAndroidSiap) {
                await loginAndroid.initialize({
                    google: { webClientId: GOOGLE_WEB_CLIENT_ID, skipAuthOnlyAuthorizationAfterSignIn: true },
                });
                googleAndroidSiap = true;
            }
            const hasil = await loginAndroid.login({ provider: "google", options: {} });
            const idToken = hasil && hasil.result && hasil.result.idToken;
            if (!idToken) throw new Error("Google did not return an ID token.");
            return idToken;
        }

        throw new Error("Sign in with Google is available in the My Habit app for Windows and Android.");
    }

    let googleAndroidSiap = false;
    function pluginLoginAndroid() {
        const cap = window.Capacitor;
        if (!cap || !cap.isNativePlatform || !cap.isNativePlatform() || !cap.Plugins) return null;
        return cap.Plugins.SocialLogin || null;
    }

    // ---------- 2) tukar ID token Google dengan sesi Firebase ----------
    async function masukFirebase(idTokenGoogle) {
        const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=${FIREBASE.apiKey}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                postBody: `id_token=${encodeURIComponent(idTokenGoogle)}&providerId=google.com`,
                requestUri: "http://localhost",
                returnSecureToken: true,
            }),
        });
        const hasil = await res.json();
        if (!res.ok) throw new Error(pesanError(hasil));

        // data di perangkat ini milik akun lain → jangan dikirim ke akun ini, ganti dengan data akun ini
        const pemilik = localStorage.getItem(KUNCI_PEMILIK);
        const gantiAkun = pemilik && pemilik !== hasil.localId;
        if (gantiAkun) {
            sedangTerapkan = true;
            kosongkanDataPerangkat();
            sedangTerapkan = false;
        }
        localStorage.setItem(KUNCI_PEMILIK, hasil.localId);

        sesi = {
            uid: hasil.localId,
            email: hasil.email,
            nama: hasil.displayName || hasil.email,
            foto: hasil.photoUrl || "",
            idToken: hasil.idToken,
            refreshToken: hasil.refreshToken,
            kedaluwarsa: Date.now() + (Number(hasil.expiresIn) - 60) * 1000,
            versiServer: 0,
            // login pertama: data yang sudah ada di perangkat ini dianggap "belum terkirim"
            kotor: !dataKosong(window.MyHabitData.ekspor().data),
            berubahPada: Date.now(),
            terakhirSync: 0,
        };
        simpanSesi();
    }

    // token Firebase berlaku 1 jam → diperbarui otomatis pakai refreshToken
    async function tokenAktif() {
        if (Date.now() < sesi.kedaluwarsa) return sesi.idToken;
        const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE.apiKey}`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(sesi.refreshToken)}`,
        });
        const hasil = await res.json();
        if (!res.ok) {
            if (res.status === 400) keluar();       // sesi dicabut / akun dihapus → minta login ulang
            throw new Error("Please sign in again.");
        }
        sesi.idToken = hasil.id_token;
        sesi.refreshToken = hasil.refresh_token;
        sesi.kedaluwarsa = Date.now() + (Number(hasil.expires_in) - 60) * 1000;
        simpanSesi();
        return sesi.idToken;
    }

    // ---------- 3) baca / tulis dokumen users/<uid> di Firestore ----------
    async function ambilDariServer() {
        const res = await fetch(urlDokumen(sesi.uid), { headers: { Authorization: `Bearer ${await tokenAktif()}` } });
        if (res.status === 404) return null;
        const hasil = await res.json();
        if (!res.ok) throw new Error(pesanError(hasil));
        const kolom = hasil.fields || {};
        return {
            versi: Number((kolom.updated_at && kolom.updated_at.integerValue) || 0),
            data: kolom.data ? JSON.parse(kolom.data.stringValue) : null,
        };
    }

    async function kirimKeServer() {
        const versi = Math.max(Date.now(), sesi.versiServer + 1);
        const res = await fetch(urlDokumen(sesi.uid), {
            method: "PATCH",
            headers: { Authorization: `Bearer ${await tokenAktif()}`, "Content-Type": "application/json" },
            body: JSON.stringify({
                fields: {
                    data: { stringValue: JSON.stringify(window.MyHabitData.ekspor()) },
                    updated_at: { integerValue: String(versi) },
                    device: { stringValue: namaPerangkat() },
                },
            }),
        });
        if (!res.ok) throw new Error(pesanError(await res.json()));
        sesi.versiServer = versi;
        sesi.kotor = false;
    }

    // ---------- indikator loading sync ----------
    //   - layar penuh (tidak bisa diklik): saat login, buka aplikasi, Sync now, dan mengganti data dari akun
    //   - label kecil di bawah: saat mengirim perubahan di belakang layar
    let indikator = null;
    let timerSelesai = null;

    function siapkanIndikator() {
        if (indikator || !document.body) return indikator;
        const gaya = document.createElement("style");
        gaya.textContent = `
            .mh-sync-layar { position: fixed; inset: 0; z-index: 9999; display: none; place-items: center;
                background: rgba(15, 15, 20, .45); backdrop-filter: blur(2px); }
            .mh-sync-layar.show { display: grid; }
            .mh-sync-kotak { display: flex; align-items: center; gap: 12px; padding: 16px 22px; border-radius: 16px;
                background: #fff; color: #111; font: 500 14px "Outfit", system-ui, sans-serif;
                box-shadow: 0 10px 30px rgba(0, 0, 0, .2); }
            .mh-sync-pil { position: fixed; left: 50%; bottom: 20px; z-index: 9998; display: none; align-items: center;
                gap: 8px; padding: 8px 14px; border-radius: 999px; transform: translateX(-50%);
                background: #111; color: #fff; font: 13px "Outfit", system-ui, sans-serif;
                box-shadow: 0 6px 20px rgba(0, 0, 0, .25); }
            .mh-sync-pil.show { display: flex; }
            .mh-sync-putar { width: 20px; height: 20px; border-radius: 50%; border: 3px solid rgba(123, 28, 255, .25);
                border-top-color: #7b1cff; animation: mh-putar .8s linear infinite; }
            .mh-sync-pil .mh-sync-putar { width: 14px; height: 14px; border-width: 2px;
                border-color: rgba(255, 255, 255, .3); border-top-color: #fff; }
            .mh-sync-pil.selesai .mh-sync-putar { display: none; }
            @keyframes mh-putar { to { transform: rotate(360deg); } }`;
        document.head.appendChild(gaya);

        const layar = document.createElement("div");
        layar.className = "mh-sync-layar";
        layar.innerHTML = '<div class="mh-sync-kotak"><span class="mh-sync-putar"></span><span></span></div>';
        const pil = document.createElement("div");
        pil.className = "mh-sync-pil";
        pil.innerHTML = '<span class="mh-sync-putar"></span><span></span>';
        document.body.append(layar, pil);
        indikator = { layar, pil };
        return indikator;
    }

    function tampilkanLoading(teks, layarPenuh) {
        const el = siapkanIndikator();
        if (!el) return;
        clearTimeout(timerSelesai);
        if (layarPenuh) {
            el.layar.lastElementChild.lastElementChild.textContent = teks;
            el.layar.classList.add("show");
            el.pil.classList.remove("show");
        } else if (!el.layar.classList.contains("show")) {
            el.pil.lastElementChild.textContent = teks;
            el.pil.classList.remove("selesai");
            el.pil.classList.add("show");
        }
    }

    function sembunyikanLoading(teksSelesai) {
        const el = siapkanIndikator();
        if (!el) return;
        el.layar.classList.remove("show");
        if (!teksSelesai) return el.pil.classList.remove("show");
        el.pil.lastElementChild.textContent = teksSelesai;
        el.pil.classList.add("show", "selesai");
        timerSelesai = setTimeout(() => el.pil.classList.remove("show"), 1500);
    }

    function terapkanDariServer(server) {
        tampilkanLoading("Loading your data…", true);
        sedangTerapkan = true;
        window.MyHabitData.impor(server.data);
        sesi.versiServer = server.versi;
        sesi.kotor = false;
        sesi.terakhirSync = Date.now();
        simpanSesi();
        localStorage.setItem(KUNCI_PEMILIK, sesi.uid);
        location.reload();
    }

    // ---------- 4) sinkronisasi: siapa yang lebih baru, itu yang dipakai ----------
    // layarPenuh = true → layar dikunci sampai sync selesai, supaya data tidak berubah di tengah proses
    async function sync(layarPenuh) {
        layarPenuh = layarPenuh === true;
        if (!sesi || sedangSync || !navigator.onLine) return;
        sedangSync = true;
        adaPerubahanSaatSync = false;
        syncTerakhirDicoba = Date.now();
        tampilkanStatus("Syncing…");
        tampilkanLoading("Syncing…", layarPenuh);
        let berhasil = false;
        try {
            const server = await ambilDariServer();

            if (!server || !server.data) {
                await kirimKeServer();                                   // akun masih kosong → unggah data perangkat ini
            } else if (server.versi > sesi.versiServer) {                // ada perubahan dari perangkat lain
                if (sesi.kotor && sesi.versiServer === 0) {
                    const pakaiAkun = confirm(
                        "Your Google account already has My Habit data.\n\n" +
                        "OK = use the data from your account (replaces this device)\n" +
                        "Cancel = keep this device's data (replaces your account)"
                    );
                    if (pakaiAkun) return terapkanDariServer(server);
                    await kirimKeServer();
                } else if (sesi.kotor && sesi.berubahPada > server.versi) {
                    await kirimKeServer();                               // perubahan di perangkat ini lebih baru
                } else {
                    return terapkanDariServer(server);
                }
            } else if (sesi.kotor) {
                await kirimKeServer();
            }

            if (adaPerubahanSaatSync) sesi.kotor = true;                // ada perubahan baru selama proses → kirim lagi
            sesi.terakhirSync = Date.now();
            simpanSesi();
            tampilkanStatus();
            berhasil = true;
        } catch (err) {
            tampilkanStatus(navigator.onLine ? "Sync failed: " + err.message : "Offline — will sync later");
        } finally {
            sedangSync = false;
            if (!sedangTerapkan) sembunyikanLoading(berhasil ? "Synced ✓" : (navigator.onLine ? "Sync failed" : "Offline"));
            if (sesi && sesi.kotor && adaPerubahanSaatSync) jadwalkanKirim();
        }
    }

    function jadwalkanKirim() {
        clearTimeout(timerKirim);
        timerKirim = setTimeout(() => sync(false), 2500);
    }

    // setiap data berubah (dari localapi.js) → tandai & kirim beberapa detik kemudian
    window.addEventListener("myhabit:changed", () => {
        if (!sesi || sedangTerapkan) return;
        sesi.kotor = true;
        sesi.berubahPada = Date.now();
        simpanSesi();
        if (sedangSync) adaPerubahanSaatSync = true;
        else jadwalkanKirim();
    });

    window.addEventListener("online", () => sync(false));
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && Date.now() - syncTerakhirDicoba > 20000) sync(false);
    });

    // ---------- 5) tombol & tampilan di menu "Your data" ----------
    async function masuk() {
        const tombol = document.getElementById("signInBtn");
        tombol.disabled = true;
        tampilkanStatus(window.pywebview ? "Finish signing in in your browser…" : "Signing in…");
        try {
            const idToken = await ambilIdTokenGoogle();
            tampilkanLoading("Signing in…", true);
            await masukFirebase(idToken);
            tampilkanStatus();
            await sync(true);
        } catch (err) {
            sembunyikanLoading();
            tampilkanStatus(err.message);
        } finally {
            tombol.disabled = false;
        }
    }

    function keluar() {
        // APK: lupakan akun yang dipilih, supaya login berikutnya bisa memilih akun lain
        const loginAndroid = pluginLoginAndroid();
        if (loginAndroid && googleAndroidSiap) loginAndroid.logout({ provider: "google" }).catch(() => {});
        sesi = null;
        simpanSesi();
        tampilkanStatus();
    }

    function waktuRelatif(ms) {
        const detik = Math.round((Date.now() - ms) / 1000);
        if (detik < 60) return "just now";
        if (detik < 3600) return Math.floor(detik / 60) + " min ago";
        if (detik < 86400) return Math.floor(detik / 3600) + " h ago";
        return Math.floor(detik / 86400) + " d ago";
    }

    let ikonAsli = null;
    function tampilkanAvatar() {
        const tombol = document.getElementById("menuBtn");
        if (!tombol) return;
        if (ikonAsli === null) ikonAsli = tombol.innerHTML;
        if (sesi && sesi.foto) {
            tombol.innerHTML = "";
            const gambar = document.createElement("img");
            gambar.src = sesi.foto;
            gambar.alt = "";
            gambar.className = "avatar-img";
            gambar.referrerPolicy = "no-referrer";
            gambar.onerror = () => { tombol.textContent = (sesi && sesi.nama ? sesi.nama[0] : "?").toUpperCase(); };
            tombol.appendChild(gambar);
        } else {
            tombol.innerHTML = ikonAsli;
        }
    }

    function tampilkanStatus(teks) {
        const status = document.getElementById("syncStatus");
        if (!status) return;
        const tampil = (id, ya) => { const el = document.getElementById(id); if (el) el.hidden = !ya; };

        tampil("signInBtn", !sesi);
        tampil("syncNowBtn", !!sesi);
        tampil("signOutBtn", !!sesi);

        if (!sesi) {
            status.textContent = teks || "Sign in with Google to keep your data in your account and use it on other devices.";
        } else {
            const info = sesi.terakhirSync ? `Last synced ${waktuRelatif(sesi.terakhirSync)}` : "Not synced yet";
            status.textContent = `${sesi.email}\n${teks || info}`;
        }
        tampilkanAvatar();
    }

    function pasangTombol() {
        const pasang = (id, fungsi) => { const el = document.getElementById(id); if (el) el.addEventListener("click", fungsi); };
        pasang("signInBtn", masuk);
        pasang("syncNowBtn", () => sync(true));
        pasang("signOutBtn", async () => {
            if (!confirm("Sign out?\n\nYour data stays on this device. If you sign in with another account, " +
                "this device will switch to that account's data.")) return;
            // kirim perubahan terakhir dulu supaya tidak ada yang tertinggal di perangkat
            if (sesi && sesi.kotor) {
                await sync(true);
                if (sesi && sesi.kotor && !confirm("Some changes haven't been synced yet (offline?).\n" +
                    "Sign out anyway? Those changes will stay only on this device.")) return;
            }
            keluar();
        });
        tampilkanStatus();
        if (sesi) sync(true);
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", pasangTombol);
    else pasangTombol();
})();
