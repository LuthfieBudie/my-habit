// =====================================================
// KALENDER.JS — kalender bulanan + catatan per tanggal di halaman Check-in
//   - ketuk tanggal → lihat / tambah / hapus catatan hari itu
//   - tanggal yang punya catatan diberi titik kecil
//   - catatannya sama dengan bagian Notes di dashboard (/api/notes)
// =====================================================
(function () {
    const $ = (id) => document.getElementById(id);
    if (!$("calGrid")) return;

    const dua = (n) => String(n).padStart(2, "0");
    const keKey = (d) => `${d.getFullYear()}-${dua(d.getMonth() + 1)}-${dua(d.getDate())}`;

    const hariIni = new Date();
    hariIni.setHours(0, 0, 0, 0);

    let bulan = new Date(hariIni.getFullYear(), hariIni.getMonth(), 1);
    let dipilih = new Date(hariIni);
    let catatan = [];

    // kotak pertama kalender = Senin di minggu tanggal 1
    function awalKotak(b) {
        const d = new Date(b);
        d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
        return d;
    }

    function tambahHari(d, n) {
        const baru = new Date(d);
        baru.setDate(baru.getDate() + n);
        return baru;
    }

    async function muatCatatan() {
        const awal = awalKotak(bulan);
        const akhir = tambahHari(awal, 41);
        try {
            const res = await fetch(`/api/notes?start=${keKey(awal)}&end=${keKey(akhir)}`);
            catatan = res.ok ? await res.json() : [];
        } catch (err) {
            catatan = [];
        }
        renderKalender();
        renderCatatan();
    }

    function renderKalender() {
        $("calTitle").textContent = bulan.toLocaleDateString("en-US", { month: "short", year: "numeric" });

        const adaCatatan = new Set(catatan.map((n) => n.note_date));
        const grid = $("calGrid");
        grid.innerHTML = "";

        const awal = awalKotak(bulan);
        for (let i = 0; i < 42; i++) {
            const d = tambahHari(awal, i);
            const key = keKey(d);
            const tombol = document.createElement("button");
            tombol.type = "button";
            tombol.className = "ci-cal-day";
            tombol.textContent = d.getDate();
            if (d.getMonth() !== bulan.getMonth()) tombol.classList.add("luar");
            if (d.getTime() === hariIni.getTime()) tombol.classList.add("hari-ini");
            if (d.getTime() === dipilih.getTime()) tombol.classList.add("dipilih");
            if (adaCatatan.has(key)) tombol.classList.add("ada-catatan");

            tombol.addEventListener("click", () => {
                dipilih = d;
                if (d.getMonth() !== bulan.getMonth()) {
                    bulan = new Date(d.getFullYear(), d.getMonth(), 1);
                    muatCatatan();
                } else {
                    renderKalender();
                    renderCatatan();
                }
            });
            grid.appendChild(tombol);
        }
    }

    function renderCatatan() {
        const key = keKey(dipilih);
        const milikHari = catatan.filter((n) => n.note_date === key);

        $("notesTitle").textContent = dipilih.getTime() === hariIni.getTime()
            ? "Today"
            : dipilih.toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "short" });
        $("notesCount").textContent = milikHari.length ? `${milikHari.length} note${milikHari.length > 1 ? "s" : ""}` : "";

        const daftar = $("notesList");
        daftar.innerHTML = "";

        if (!milikHari.length) {
            const kosong = document.createElement("li");
            kosong.className = "ci-notes-empty";
            kosong.textContent = "No notes for this day";
            daftar.appendChild(kosong);
            return;
        }

        milikHari.forEach((n) => {
            const li = document.createElement("li");
            li.className = "ci-note";

            const isi = document.createElement("p");
            isi.textContent = n.content;

            const jam = document.createElement("span");
            jam.className = "ci-note-time";
            jam.textContent = (n.created_at || "").slice(11, 16);

            const hapus = document.createElement("button");
            hapus.type = "button";
            hapus.className = "ci-note-del";
            hapus.title = "Delete note";
            hapus.textContent = "✕";
            hapus.addEventListener("click", () => hapusCatatan(n.id));

            li.append(isi, jam, hapus);
            daftar.appendChild(li);
        });
    }

    async function tambahCatatan(isi) {
        $("noteError").textContent = "";
        try {
            const res = await fetch("/api/notes", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ date: keKey(dipilih), content: isi }),
            });
            const hasil = await res.json();
            if (!res.ok) throw new Error(hasil.error || "Failed to save the note");
            catatan.push(hasil);
            $("noteInput").value = "";
            renderKalender();
            renderCatatan();
            $("notesList").scrollTop = $("notesList").scrollHeight;   // tampilkan catatan yang baru ditambah
        } catch (err) {
            $("noteError").textContent = err.message;
        }
    }

    async function hapusCatatan(id) {
        if (!confirm("Delete this note?")) return;
        try {
            const res = await fetch(`/api/notes/${id}`, { method: "DELETE" });
            if (!res.ok) throw new Error();
            catatan = catatan.filter((n) => n.id !== id);
            renderKalender();
            renderCatatan();
        } catch (err) {
            $("noteError").textContent = "Failed to delete the note";
        }
    }

    $("calPrev").addEventListener("click", () => {
        bulan = new Date(bulan.getFullYear(), bulan.getMonth() - 1, 1);
        muatCatatan();
    });
    $("calNext").addEventListener("click", () => {
        bulan = new Date(bulan.getFullYear(), bulan.getMonth() + 1, 1);
        muatCatatan();
    });

    $("noteForm").addEventListener("submit", (e) => {
        e.preventDefault();
        const isi = $("noteInput").value.trim();
        if (isi) tambahCatatan(isi);
    });

    // Enter = simpan, Shift+Enter = baris baru
    $("noteInput").addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            $("noteForm").requestSubmit();
        }
    });

    // HP yang sangat kecil: placeholder dipendekkan supaya tidak terpotong
    if (window.innerWidth <= 350) $("noteInput").placeholder = "Note…";

    muatCatatan();
})();
