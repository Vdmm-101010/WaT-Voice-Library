(() => {
  "use strict";

  const cfg = window.WAT_CONFIG || {};
  const LANGS = [
    { code:"sr", name:"Сербська", flag:"🇷🇸", sample:"Zdravo! Kako si? Danas učim nove reči." },
    { code:"be", name:"Білоруська", flag:"🇧🇾", sample:"Прывітанне! Як справы? Сёння я вывучаю новыя словы." },
    { code:"ja", name:"Японська", flag:"🇯🇵", sample:"こんにちは。今日は新しい言葉を勉強しています。" },
    { code:"en", name:"Англійська", flag:"🇬🇧", sample:"Hello! How are you? Today I'm learning new words." },
    { code:"de", name:"Німецька", flag:"🇩🇪", sample:"Hallo! Wie geht es dir? Heute lerne ich neue Wörter." },
    { code:"fr", name:"Французька", flag:"🇫🇷", sample:"Bonjour ! Comment ça va ? Aujourd'hui, j'apprends de nouveaux mots." },
    { code:"es", name:"Іспанська", flag:"🇪🇸", sample:"¡Hola! ¿Cómo estás? Hoy estoy aprendiendo palabras nuevas." }
  ];

  const state = {
    client:null, session:null, user:null, page:"overview",
    adminConfigured:false, adminError:"", dashboard:null,
    catalog:[], voices:[], audioCache:[], voiceSamples:[],
    selectedCatalog:new Set(), catalogFilter:{language:"all",status:"all",query:""},
    generationLanguage:"sr", voiceLanguage:"sr", voiceForm:{}, previewUrl:"", busy:false,
    resendTimer:null, resendCooldownUntil:0
  };

  const $ = (selector, root=document) => root.querySelector(selector);
  const $$ = (selector, root=document) => [...root.querySelectorAll(selector)];
  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
  })[char]);
  const language = code => LANGS.find(item => item.code === code) || {code,name:code,flag:"🌐"};
  const fmt = value => new Intl.NumberFormat("uk-UA").format(Number(value || 0));
  const isoNow = () => new Date().toISOString();
  const toast = (message, error=false) => {
    const root=$("#toastRoot");
    const node=document.createElement("div");
    node.className="toast"+(error?" error":"");
    node.textContent=message;
    root.append(node);
    setTimeout(()=>node.remove(),5200);
  };

  function setAuthMessage(message, isError=false) {
    const node=$("#authMessage");
    node.textContent=message || "";
    node.style.color=isError?"#ffc0cc":"#c4d4f4";
  }

  async function invokeAdmin(action, payload={}) {
    if (!state.client) throw new Error("Supabase ще не ініціалізовано.");
    const {data,error}=await state.client.functions.invoke("wat-admin",{body:{action,...payload}});
    if (error) {
      let detail=error.message || "Не вдалося виконати запит.";
      let code="";
      try {
        if (error.context && typeof error.context.json==="function") {
          const body=await error.context.json();
          detail=body.error || detail;
          code=body.code || "";
        }
      } catch {}
      const wrapped=new Error(detail);
      wrapped.code=code;
      throw wrapped;
    }
    if (data?.error) {
      const wrapped=new Error(data.error);
      wrapped.code=data.code || "";
      throw wrapped;
    }
    return data;
  }

  async function loadWorkspace() {
    state.adminConfigured=false;
    state.adminError="";
    try {
      const dashboard=await invokeAdmin("dashboard");
      state.dashboard=dashboard;
      state.voices=dashboard.voices || [];
      state.adminConfigured=true;
      const [catalog,audio,voices]=await Promise.all([
        invokeAdmin("catalog.list"),
        invokeAdmin("audio.list"),
        invokeAdmin("voices.list")
      ]);
      state.catalog=catalog.items || [];
      state.audioCache=audio.cache || [];
      state.voiceSamples=audio.samples || [];
      state.voices=voices.voices || state.voices;
      $("#connectionLabel").textContent="Supabase підключено";
    } catch (error) {
      state.adminError=error.message;
      state.adminConfigured=false;
      $("#connectionLabel").textContent=error.code==="ADMIN_NOT_CONFIGURED"?"Потрібне налаштування":"Перевірка доступу";
    }
    renderPage();
  }

  function renderAuth() {
    $("#authScreen").classList.remove("hidden");
    $("#appShell").classList.add("hidden");
  }

  function renderShell() {
    $("#authScreen").classList.add("hidden");
    $("#appShell").classList.remove("hidden");
    $("#sideEmail").textContent=state.user?.email || "Адміністратор";
  }

  function showPage(page) {
    state.page=page;
    $$(".nav-item").forEach(button=>button.classList.toggle("active",button.dataset.page===page));
    renderPage();
  }

  const pageTitles={
    overview:"Огляд",catalog:"Каталог слів",voices:"Голосова студія",
    generate:"Генерація",storage:"Аудіосховище",settings:"Налаштування"
  };

  function heading(title,subtitle,actions="") {
    return `<div class="page-heading"><div><p class="eyebrow">WAT AUDIO WORKSPACE</p><h1>${title}</h1><p>${subtitle}</p></div><div class="heading-actions">${actions}</div></div>`;
  }

  function statCard(label,value,foot,icon) {
    return `<article class="glass-card-soft stat-card"><div class="stat-top"><span>${label}</span><span class="stat-icon">${icon}</span></div><div class="stat-value">${value}</div><div class="stat-foot">${foot}</div></article>`;
  }

  function renderLocked() {
    const uid=state.user?.id || "";
    return heading("Майже готово","Потрібно один раз дозволити цьому акаунту керувати бібліотекою.")+
      `<div class="notice"><strong>Доступ адміністратора ще не налаштований.</strong><br>${escapeHtml(state.adminError || "Додай свій Auth User ID до секретів Edge Function.")}</div>
      <div class="grid section-grid">
        <section class="glass-card panel">
          <div class="panel-head"><div><div class="panel-title">Твій Supabase User ID</div><div class="panel-subtitle">Це не пароль і не API-ключ. Він потрібен для персонального allowlist.</div></div><span class="pill warn">1 раз</span></div>
          <div class="copy-row"><input class="field mono" readonly value="${escapeHtml(uid)}" id="userIdField"><button class="btn btn-primary" data-action="copy-user-id">Копіювати</button></div>
          <div class="info-box" style="margin-top:14px">Supabase → Project Settings → Edge Functions → Secrets. Додай секрет <span class="code-chip">WAT_ADMIN_USER_IDS</span>, а як значення встав цей UUID. Не додавай його в GitHub — тільки в Supabase Secrets.</div>
        </section>
        <section class="glass-card panel">
          <div class="panel-head"><div><div class="panel-title">Порядок запуску</div><div class="panel-subtitle">Сайт уже підключений до твого Supabase.</div></div></div>
          <div class="step-list">
            <div class="step"><span class="step-number">1</span><div><strong>Додай User ID</strong><p>Збережи секрет WAT_ADMIN_USER_IDS у Supabase.</p></div></div>
            <div class="step"><span class="step-number">2</span><div><strong>Додай ключ озвучення</strong><p>Після вибору API-провайдера додамо ELEVENLABS_API_KEY у ті самі секрети.</p></div></div>
            <div class="step"><span class="step-number">3</span><div><strong>Онови сторінку</strong><p>Після збереження секрету натисни «Перевірити доступ».</p></div></div>
          </div>
          <button class="btn btn-primary" data-action="refresh" style="margin-top:18px">Перевірити доступ</button>
        </section>
      </div>`;
  }

  function renderOverview() {
    const d=state.dashboard || {};
    const counts=d.counts || {};
    const usage=d.usage || {};
    const month=usage.month || {};
    const limit=Number(usage.monthly_limit || 2500);
    const chars=Number(month.generated_characters || 0);
    const percent=Math.min(100,Math.round(chars/limit*100));
    const voiceRows=LANGS.map(lang=>{
      const voice=state.voices.find(v=>v.language_code===lang.code && v.enabled);
      return `<div class="glass-card-soft language-card"><div class="language-card-top"><span class="language-flag">${lang.flag}</span><span class="pill ${voice?"good":"warn"}">${voice?"Готовий":"Не вибрано"}</span></div><strong>${lang.name}</strong><small>${voice?escapeHtml(voice.voice_name || voice.voice_id):"Потрібно вибрати голос"}</small></div>`;
    }).join("");
    return heading("Голосова бібліотека","Керуйте мовами, тестовими голосами та готовими MP3.")+
      `<div class="grid stats-grid">
        ${statCard("Записів у каталозі",fmt(counts.catalog),"Слова та приклади","▤")}
        ${statCard("Готові MP3",fmt(counts.audio_ready),"Збережені у wat-audio","♫")}
        ${statCard("Невдалі записи",fmt(counts.audio_failed),"Можна повторити після перевірки","!")}
        ${statCard("Витрачено символів",fmt(chars)+" / "+fmt(limit),"Спільний ліміт поточного місяця","◷")}
      </div>
      <div class="grid section-grid">
        <section class="glass-card panel">
          <div class="panel-head"><div><div class="panel-title">Стан семи мов</div><div class="panel-subtitle">Поточна конфігурація голосів</div></div><button class="btn btn-quiet btn-small" data-action="navigate" data-page="voices">Голосова студія ↗</button></div>
          <div class="grid language-grid">${voiceRows}</div>
        </section>
        <section class="glass-card panel">
          <div class="panel-head"><div><div class="panel-title">Місячний бюджет</div><div class="panel-subtitle">Внутрішній ліміт WaT, не тариф провайдера</div></div><span class="pill">${percent}%</span></div>
          <div class="stat-value">${fmt(chars)} <span class="muted" style="font-size:14px;font-weight:600">символів</span></div>
          <div class="progress-track"><div class="progress-fill" style="width:${percent}%"></div></div>
          <div class="progress-meta"><span>Використано</span><span>${fmt(limit-chars)} залишилося</span></div>
          <div class="info-box">Кешоване аудіо відтворюється без повторного запиту до ElevenLabs. Генерація нових записів враховується в ліміт.</div>
        </section>
      </div>
      <section class="glass-card panel" style="margin-top:14px">
        <div class="panel-head"><div><div class="panel-title">Почати роботу</div><div class="panel-subtitle">Поки що нічого не генерується автоматично.</div></div></div>
        <div class="grid language-grid">
          <button class="glass-card-soft language-card" data-action="navigate" data-page="catalog" style="text-align:left;color:inherit"><span class="pill">01 · Каталог</span><strong>Імпортувати слова</strong><small>Початковий набір із 20 слів на мову та приклади</small></button>
          <button class="glass-card-soft language-card" data-action="navigate" data-page="voices" style="text-align:left;color:inherit"><span class="pill">02 · Голоси</span><strong>Перевірити звучання</strong><small>Один тестовий фрагмент для кожної мови</small></button>
          <button class="glass-card-soft language-card" data-action="navigate" data-page="generate" style="text-align:left;color:inherit"><span class="pill">03 · Генерація</span><strong>Створити MP3</strong><small>Тільки після перевірки записів</small></button>
          <button class="glass-card-soft language-card" data-action="navigate" data-page="storage" style="text-align:left;color:inherit"><span class="pill">04 · Сховище</span><strong>Переглянути аудіо</strong><small>Відтворення та контроль готових файлів</small></button>
        </div>
      </section>`;
  }

  function filteredCatalog() {
    const f=state.catalogFilter;
    const q=f.query.trim().toLocaleLowerCase();
    return state.catalog.filter(item=>
      (f.language==="all" || item.language_code===f.language) &&
      (f.status==="all" || item.status===f.status) &&
      (!q || (item.text+" "+(item.translation_uk||"")).toLocaleLowerCase().includes(q))
    );
  }

  function renderCatalog() {
    const items=filteredCatalog();
    const languages=[...new Set(state.catalog.map(x=>x.language_code))];
    const rows=items.map(item=>{
      const lang=language(item.language_code);
      return `<tr>
        <td><input class="check" type="checkbox" data-select-id="${item.catalog_id}" ${state.selectedCatalog.has(item.catalog_id)?"checked":""}></td>
        <td><span class="pill">${lang.flag} ${lang.name}</span></td>
        <td><div class="word-main">${escapeHtml(item.text)}</div><div class="word-translation">${escapeHtml(item.translation_uk||"—")}</div></td>
        <td>${item.item_type==="word"?"Слово":"Приклад"}</td>
        <td><span class="pill ${item.status==="approved"?"good":item.status==="disabled"?"bad":"warn"}">${item.status==="approved"?"Перевірено":item.status==="disabled"?"Вимкнено":"Чернетка"}</span></td>
        <td><div class="row-actions">${item.status!=="approved"?`<button class="btn btn-primary btn-small" data-action="catalog-status" data-id="${item.catalog_id}" data-status="approved">Перевірити</button>`:`<button class="btn btn-quiet btn-small" data-action="catalog-status" data-id="${item.catalog_id}" data-status="draft">У чернетку</button>`}</div></td>
      </tr>`;
    }).join("");
    return heading("Каталог слів","Початковий набір і власні записи. Нові записи імпортуються як чернетки.",
      `<button class="btn btn-primary" data-action="import-catalog">Імпортувати 154 записи</button>`) +
      `<section class="glass-card panel">
        <div class="toolbar">
          <input class="field" id="catalogSearch" placeholder="Пошук слова або перекладу…" value="${escapeHtml(state.catalogFilter.query)}">
          <select class="select" id="catalogLangFilter"><option value="all">Усі мови</option>${LANGS.map(l=>`<option value="${l.code}" ${state.catalogFilter.language===l.code?"selected":""}>${l.flag} ${l.name}</option>`).join("")}</select>
          <select class="select" id="catalogStatusFilter"><option value="all">Усі статуси</option><option value="draft" ${state.catalogFilter.status==="draft"?"selected":""}>Чернетки</option><option value="approved" ${state.catalogFilter.status==="approved"?"selected":""}>Перевірені</option><option value="disabled" ${state.catalogFilter.status==="disabled"?"selected":""}>Вимкнені</option></select>
        </div>
        <div class="toolbar">
          <span class="muted" style="font-size:10px">Показано ${items.length} із ${state.catalog.length}</span>
          <span style="flex:1"></span>
          <button class="btn btn-quiet btn-small" data-action="approve-selected" ${state.selectedCatalog.size?"":"disabled"}>Позначити перевіреними (${state.selectedCatalog.size})</button>
          <button class="btn btn-quiet btn-small" data-action="clear-selection">Зняти вибір</button>
        </div>
        <div class="table-wrap"><table><thead><tr><th></th><th>Мова</th><th>Текст / переклад</th><th>Тип</th><th>Статус</th><th>Дія</th></tr></thead><tbody>${rows||`<tr><td colspan="6"><div class="empty-state"><strong>Записів ще немає</strong><p>Натисни «Імпортувати 154 записи», щоб додати початковий набір у вигляді чернеток.</p></div></td></tr>`}</tbody></table></div>
      </section>
      <section class="glass-card panel" style="margin-top:14px">
        <div class="panel-head"><div><div class="panel-title">Додати власний запис</div><div class="panel-subtitle">Запис спершу з'явиться як чернетка.</div></div></div>
        <form id="catalogForm" class="form-grid">
          <div class="field-wrap"><label>Мова</label><select class="select" name="language_code" required>${LANGS.map(l=>`<option value="${l.code}">${l.flag} ${l.name}</option>`).join("")}</select></div>
          <div class="field-wrap"><label>Тип</label><select class="select" name="item_type"><option value="word">Слово</option><option value="example">Приклад речення</option></select></div>
          <div class="field-wrap"><label>Текст мовою оригіналу</label><input class="field" name="text" maxlength="600" required placeholder="Наприклад, Zdravo"></div>
          <div class="field-wrap"><label>Переклад українською</label><input class="field" name="translation_uk" maxlength="600" placeholder="Привіт"></div>
          <div><button class="btn btn-primary" type="submit">Додати як чернетку</button></div>
        </form>
      </section>`;
  }

  function renderVoices() {
    const active=language(state.voiceLanguage);
    const config=state.voices.find(v=>v.language_code===state.voiceLanguage);
    const form=state.voiceForm[state.voiceLanguage] || {};
    const sampleText=form.sample_text || active.sample || "";
    const ready=Boolean(config?.enabled);
    return heading("Голосова студія","Підбери один голос для кожної мови. Спочатку тест, потім збереження.")+
      `<div class="notice"><strong>Обережно з тестами:</strong> кожна нова проба витрачає символи з ліміту WaT. Повторне прослуховування збереженого MP3 не генерує його заново. API-ключ не вводиться на цій сторінці.</div>
      <section class="glass-card panel">
        <div class="toolbar"><label class="muted" for="voiceLanguageSelect" style="font-size:11px">Мова для налаштування</label><select class="select" id="voiceLanguageSelect">${LANGS.map(l=>`<option value="${l.code}" ${l.code===state.voiceLanguage?"selected":""}>${l.flag} ${l.name}</option>`).join("")}</select><span class="pill ${ready?"good":"warn"}">${ready?"Голос збережено":"Голос не вибрано"}</span></div>
        <div class="grid section-grid">
          <div class="glass-card-soft panel">
            <div class="panel-head"><div><div class="panel-title">${active.flag} ${active.name}</div><div class="panel-subtitle">Налаштування голосу Eleven v4</div></div><span class="pill">eleven_v4</span></div>
            <div class="form-stack">
              <div class="field-wrap"><label for="voiceId">Voice ID</label><input id="voiceId" class="field mono" placeholder="Встав ID голосу з Voice Library" value="${escapeHtml(form.voice_id || config?.voice_id || "")}"><div class="field-help">Voice ID — технічний ідентифікатор голосу. Назва голосу сама по собі не підходить.</div></div>
              <div class="field-wrap"><label for="voiceName">Назва голосу (для себе)</label><input id="voiceName" class="field" placeholder="Наприклад, Serbian · Natural 01" value="${escapeHtml(form.voice_name || config?.voice_name || "")}"></div>
              <div class="field-wrap"><label for="voiceText">Тестове речення</label><textarea id="voiceText" class="textarea" maxlength="600">${escapeHtml(sampleText)}</textarea><div class="field-help">Короткий текст допоможе оцінити вимову, ритм і наголос. Для першого тесту не використовуй довгі тексти.</div></div>
              <div class="row-actions"><button class="btn btn-primary" data-action="test-voice">Згенерувати пробу</button><button class="btn btn-quiet" data-action="save-voice" ${!form.lastTestUrl?"disabled":""}>Зберегти цей голос</button></div>
              ${form.lastTestUrl?`<div class="audio-sample"><small>Остання тестова проба · ${fmt(form.lastTestChars||0)} символів</small><audio class="audio-player" controls preload="none" src="${escapeHtml(form.lastTestUrl)}"></audio></div>`:""}
            </div>
          </div>
          <div class="glass-card-soft panel">
            <div class="panel-head"><div><div class="panel-title">Поточна конфігурація</div><div class="panel-subtitle">Дані з бази Supabase</div></div></div>
            ${config?`<div class="step-list">
              <div class="step"><span class="step-number">✓</span><div><strong>${escapeHtml(config.voice_name || "Збережений голос")}</strong><p>Voice ID: <span class="mono">${escapeHtml(config.voice_id)}</span></p></div></div>
              <div class="step"><span class="step-number">2</span><div><strong>Статус: ${config.enabled?"активний":"вимкнений"}</strong><p>Останнє оновлення: ${new Date(config.updated_at).toLocaleString("uk-UA")}</p></div></div>
            </div><button class="btn btn-danger btn-small" style="margin-top:16px" data-action="disable-voice" data-language="${active.code}">Вимкнути цей голос</button>`:
            `<div class="empty-state"><div class="empty-icon">◖))</div><strong>Голос ще не налаштований</strong><p>Введи Voice ID, послухай коротку пробу та збережи вибір. Це не створить масову бібліотеку — лише зафіксує конфігурацію.</p></div>`}
            <div class="info-box" style="margin-top:15px">Після збереження голос стане доступним для генерації схвалених словникових записів. Якщо змінити голос пізніше, новий Voice ID автоматично створить окрему версію аудіокешу.</div>
            <a class="btn btn-quiet btn-small" href="https://elevenlabs.io/app/voice-library" target="_blank" rel="noopener noreferrer" style="display:inline-block;text-decoration:none;margin-top:14px">Відкрити каталог голосів ↗</a>
          </div>
        </div>
      </section>
      <section class="glass-card panel" style="margin-top:14px">
        <div class="panel-head"><div><div class="panel-title">Стан усіх семи мов</div><div class="panel-subtitle">Вибирай мову, щоб перейти до її налаштувань.</div></div></div>
        <div class="grid language-grid">${LANGS.map(l=>{
          const v=state.voices.find(x=>x.language_code===l.code && x.enabled);
          return `<button class="glass-card-soft language-card" data-action="choose-voice-language" data-language="${l.code}" style="text-align:left;color:inherit"><div class="language-card-top"><span class="language-flag">${l.flag}</span><span class="pill ${v?"good":"warn"}">${v?"Активний":"Не вибрано"}</span></div><strong>${l.name}</strong><small>${escapeHtml(v?.voice_name || "Очікує налаштування")}</small></button>`;
        }).join("")}</div>
      </section>`;
  }

  function renderGenerate() {
    const lang=language(state.generationLanguage);
    const approved=state.catalog.filter(item=>item.language_code===lang.code && item.status==="approved");
    const voice=state.voices.find(v=>v.language_code===lang.code && v.enabled);
    const rows=approved.map(item=>`<tr><td><input class="check" type="checkbox" data-generate-id="${item.catalog_id}" ${state.selectedCatalog.has(item.catalog_id)?"checked":""}></td><td><div class="word-main">${escapeHtml(item.text)}</div><div class="word-translation">${escapeHtml(item.translation_uk||"")}</div></td><td>${item.item_type==="word"?"Слово":"Приклад"}</td><td><span class="pill good">Перевірено</span></td></tr>`).join("");
    return heading("Генерація аудіо","Створюй MP3 тільки для перевірених фраз. Запити виконуються невеликими пакетами.")+
      `<div class="notice"><strong>Перед генерацією:</strong> потрібен активний голос для вибраної мови та секрет ELEVENLABS_API_KEY у Supabase. Один запит обробляє до п'яти записів; уже наявні файли беруться з кешу.</div>
      <section class="glass-card panel">
        <div class="toolbar"><select class="select" id="generationLanguage">${LANGS.map(l=>`<option value="${l.code}" ${l.code===lang.code?"selected":""}>${l.flag} ${l.name}</option>`).join("")}</select><span class="pill ${voice?"good":"warn"}">${voice?"Голос налаштований":"Спочатку вибери голос"}</span><span class="muted" style="font-size:10px">${approved.length} перевірених записів</span></div>
        <div class="toolbar"><button class="btn btn-quiet btn-small" data-action="select-all-approved">Вибрати всі видимі</button><button class="btn btn-primary btn-small" data-action="generate-selected" ${voice && state.selectedCatalog.size?"":"disabled"}>Створити вибрані (${state.selectedCatalog.size})</button><span class="muted" style="font-size:10px">Пакет: максимум 5</span></div>
        <div class="table-wrap"><table><thead><tr><th></th><th>Текст / переклад</th><th>Тип</th><th>Статус</th></tr></thead><tbody>${rows||`<tr><td colspan="4"><div class="empty-state"><strong>Немає записів для генерації</strong><p>Спочатку імпортуй каталог і познач перевірені фрази у вкладці «Каталог слів».</p></div></td></tr>`}</tbody></table></div>
        <div id="generationLog" class="info-box" style="margin-top:14px">Поки що генерація не запускалася.</div>
      </section>`;
  }

  function renderStorage() {
    const rows=state.audioCache.map(item=>{
      const lang=language(item.language_code);
      return `<tr><td>${lang.flag} ${lang.name}</td><td><div class="word-main">${escapeHtml(item.normalized_text)}</div><div class="word-translation">${item.cache_scope==="shared"?"Спільна бібліотека":"Особисте аудіо"}</div></td><td><span class="pill ${item.status==="ready"?"good":item.status==="failed"?"bad":"warn"}">${item.status==="ready"?"Готово":item.status==="failed"?"Помилка":"У процесі"}</span></td><td>${new Date(item.created_at).toLocaleString("uk-UA")}</td><td>${item.audio_url?`<audio controls preload="none" src="${escapeHtml(item.audio_url)}" style="width:150px;height:30px"></audio>`:"—"}</td></tr>`;
    }).join("");
    const samples=state.voiceSamples.map(item=>{
      const lang=language(item.language_code);
      return `<tr><td>${lang.flag} ${lang.name}</td><td><div class="word-main">${escapeHtml(item.voice_name||item.voice_id)}</div><div class="word-translation">${escapeHtml(item.sample_text)}</div></td><td>${new Date(item.created_at).toLocaleString("uk-UA")}</td><td>${item.audio_url?`<audio controls preload="none" src="${escapeHtml(item.audio_url)}" style="width:150px;height:30px"></audio>`:"—"}</td><td><button class="btn btn-danger btn-small" data-action="delete-sample" data-id="${item.sample_id}">Видалити</button></td></tr>`;
    }).join("");
    return heading("Аудіосховище","Готові словникові MP3 та приватні проби голосів.")+
      `<section class="glass-card panel">
        <div class="panel-head"><div><div class="panel-title">Словникові записи</div><div class="panel-subtitle">Останні 100 записів з wat-audio</div></div><button class="btn btn-quiet btn-small" data-action="refresh">Оновити</button></div>
        <div class="table-wrap"><table><thead><tr><th>Мова</th><th>Текст</th><th>Стан</th><th>Створено</th><th>Прослухати</th></tr></thead><tbody>${rows||`<tr><td colspan="5"><div class="empty-state"><strong>Поки що аудіофайлів немає</strong><p>Коли створиш першу пробу або словниковий запис, він з'явиться тут.</p></div></td></tr>`}</tbody></table></div>
      </section>
      <section class="glass-card panel" style="margin-top:14px">
        <div class="panel-head"><div><div class="panel-title">Проби голосів</div><div class="panel-subtitle">Приватні тестові MP3 твого акаунта</div></div></div>
        <div class="table-wrap"><table><thead><tr><th>Мова</th><th>Голос / текст</th><th>Створено</th><th>Прослухати</th><th></th></tr></thead><tbody>${samples||`<tr><td colspan="5"><div class="empty-state"><strong>Проб ще немає</strong><p>Створи перший тест у «Голосовій студії».</p></div></td></tr>`}</tbody></table></div>
      </section>`;
  }

  function renderSettings() {
    const uid=state.user?.id || "";
    const usage=state.dashboard?.usage || {};
    return heading("Налаштування","Підключення, доступ адміністратора та обмеження генерації.")+
      `<div class="grid section-grid">
        <section class="glass-card panel">
          <div class="panel-head"><div><div class="panel-title">Обліковий запис</div><div class="panel-subtitle">Поточна Supabase-сесія</div></div><span class="pill good">Увійшли</span></div>
          <div class="field-wrap"><label>Email</label><input class="field" readonly value="${escapeHtml(state.user?.email||"")}"></div>
          <div class="field-wrap" style="margin-top:12px"><label>Auth User ID</label><div class="copy-row"><input id="userIdField" class="field mono" readonly value="${escapeHtml(uid)}"><button class="btn btn-quiet btn-small" data-action="copy-user-id">Копіювати</button></div></div>
          <div class="info-box" style="margin-top:14px">Цей UUID має бути в секреті <span class="code-chip">WAT_ADMIN_USER_IDS</span>. Не додавай до репозиторію секретні ключі.</div>
        </section>
        <section class="glass-card panel">
          <div class="panel-head"><div><div class="panel-title">Ліміти WaT</div><div class="panel-subtitle">Поточні серверні обмеження</div></div></div>
          <div class="step-list">
            <div class="step"><span class="step-number">1</span><div><strong>${fmt(usage.monthly_limit||2500)} символів на місяць</strong><p>Загальний ліміт для всього сайту.</p></div></div>
            <div class="step"><span class="step-number">2</span><div><strong>${fmt(usage.daily_character_limit||500)} символів на день</strong><p>Для поточного користувача.</p></div></div>
            <div class="step"><span class="step-number">3</span><div><strong>${fmt(usage.daily_generation_limit||20)} генерацій на день</strong><p>Кешоване аудіо не витрачає ліміт повторно.</p></div></div>
          </div>
          <div class="info-box" style="margin-top:15px">Ці числа — запобіжники всередині WaT. Вони не є тарифом або гарантією безкоштовного використання ElevenLabs.</div>
        </section>
      </div>
      <section class="glass-card panel" style="margin-top:14px">
        <div class="panel-head"><div><div class="panel-title">Секрети Supabase Edge Functions</div><div class="panel-subtitle">Зберігаються тільки на сервері</div></div></div>
        <div class="step-list">
          <div class="step"><span class="step-number">01</span><div><strong><span class="code-chip">WAT_ADMIN_USER_IDS</span></strong><p>Твій UUID із блоку вище. Саме він відкриває панель адміністрування.</p></div></div>
          <div class="step"><span class="step-number">02</span><div><strong><span class="code-chip">ELEVENLABS_API_KEY</span></strong><p>Приватний API-ключ провайдера. Не вставляй його у форму сайту або GitHub.</p></div></div>
        </div>
        <a class="btn btn-quiet btn-small" href="https://supabase.com/dashboard/project/${escapeHtml(cfg.projectRef)}/functions/secrets" target="_blank" rel="noopener noreferrer" style="display:inline-block;text-decoration:none;margin-top:16px">Відкрити Supabase Secrets ↗</a>
      </section>
      <section class="glass-card panel" style="margin-top:14px">
        <div class="panel-head"><div><div class="panel-title">Дані GitHub Pages</div><div class="panel-subtitle">Статичний сайт без Netlify</div></div></div>
        <p class="muted" style="font-size:11px;line-height:1.6">Після ввімкнення GitHub Pages додай точну адресу цієї сторінки до Supabase → Authentication → URL Configuration → Redirect URLs. Для цього репозиторію очікувана адреса:</p>
        <div class="copy-row"><input class="field mono" readonly value="https://vdmm-101010.github.io/WaT-Voice-Library/"><button class="btn btn-quiet btn-small" data-action="copy-pages-url">Копіювати</button></div>
      </section>`;
  }

  function renderPage() {
    $("#pageCrumb").textContent=pageTitles[state.page] || "Огляд";
    if (!state.adminConfigured) {
      $("#pageContent").innerHTML=renderLocked();
      $$(".nav-item").forEach(n=>n.classList.toggle("active",n.dataset.page==="settings"));
      return;
    }
    const renderers={overview:renderOverview,catalog:renderCatalog,voices:renderVoices,generate:renderGenerate,storage:renderStorage,settings:renderSettings};
    $("#pageContent").innerHTML=(renderers[state.page]||renderOverview)();
    $("#pageCrumb").textContent=pageTitles[state.page] || "Огляд";
  }

  async function refreshWorkspace() {
    if (!state.session) return;
    $("#connectionLabel").textContent="Оновлення…";
    await loadWorkspace();
    toast(state.adminConfigured?"Дані оновлено.":"Потрібна перевірка налаштувань доступу.",!state.adminConfigured);
  }

  async function importCatalog() {
    try {
      const response=await fetch("./data/catalog-seed.json",{cache:"no-store"});
      if (!response.ok) throw new Error("Не вдалося завантажити файл початкового каталогу.");
      const items=await response.json();
      const result=await invokeAdmin("catalog.import",{items});
      toast(`Додано ${result.inserted} записів; пропущено ${result.skipped} дублікатів.`);
      await loadWorkspace();
    } catch(error) { toast(error.message,true); }
  }

  async function setCatalogStatus(ids,status) {
    if (!ids.length) return toast("Спочатку вибери записи.",true);
    try {
      const result=await invokeAdmin("catalog.status",{catalog_ids:ids,status});
      state.selectedCatalog.clear();
      toast(`Оновлено записів: ${result.updated}.`);
      await loadWorkspace();
    } catch(error) { toast(error.message,true); }
  }

  async function testVoice() {
    const code=state.voiceLanguage;
    const form={
      voice_id:$("#voiceId")?.value.trim()||"",
      voice_name:$("#voiceName")?.value.trim()||"",
      sample_text:$("#voiceText")?.value.trim()||""
    };
    state.voiceForm[code]=form;
    if (!form.voice_id || !form.sample_text) return toast("Вкажи Voice ID і тестове речення.",true);
    const button=$('[data-action="test-voice"]');
    if (button) {button.disabled=true;button.textContent="Генерую пробу…";}
    try {
      const result=await invokeAdmin("voices.test",{language_code:code,voice_id:form.voice_id,voice_name:form.voice_name,text:form.sample_text});
      state.voiceForm[code]={...form,lastTestUrl:result.audio_url,lastTestChars:result.characters_charged};
      toast("Тестовий MP3 збережено в Supabase Storage.");
      await loadWorkspace();
      state.page="voices";
      renderPage();
    } catch(error) { toast(error.message,true); if(button){button.disabled=false;button.textContent="Згенерувати пробу";} }
  }

  async function saveVoice() {
    const code=state.voiceLanguage;
    const form=state.voiceForm[code] || {};
    const voice_id=$("#voiceId")?.value.trim()||form.voice_id||"";
    const voice_name=$("#voiceName")?.value.trim()||"";
    const sample_text=$("#voiceText")?.value.trim()||"";
    if (!form.lastTestUrl) return toast("Спочатку згенеруй і прослухай тестову пробу.",true);
    try {
      await invokeAdmin("voices.save",{language_code:code,voice_id,voice_name,sample_text});
      toast("Голос збережено та активовано для цієї мови.");
      await loadWorkspace();
    } catch(error) { toast(error.message,true); }
  }

  async function generateSelected() {
    const ids=[...state.selectedCatalog];
    if (!ids.length) return toast("Вибери записи для генерації.",true);
    const log=$("#generationLog");
    if (log) log.textContent="Підготовка пакетів…";
    let ok=0,errors=0;
    for(let i=0;i<ids.length;i+=5) {
      const chunk=ids.slice(i,i+5);
      if(log) log.textContent=`Пакет ${Math.floor(i/5)+1}: обробляю ${chunk.length} записів… Усього готово: ${ok}.`;
      try {
        const {data,error}=await state.client.functions.invoke("wat-tts",{body:{catalog_ids:chunk}});
        if(error) throw error;
        for(const item of data?.results||[]) { if(item.ok) ok++; else errors++; }
      } catch { errors+=chunk.length; }
    }
    state.selectedCatalog.clear();
    await loadWorkspace();
    const msg=`Завершено. Успішно: ${ok}; з помилками: ${errors}. Перевір аудіосховище.`;
    const logAfter=$("#generationLog");
    if(logAfter) logAfter.textContent=msg;
    toast(msg,errors>0);
  }

  async function deleteSample(id) {
    if(!confirm("Видалити цей тестовий MP3 зі сховища?")) return;
    try {
      await invokeAdmin("audio.delete_sample",{sample_id:id});
      toast("Тестовий запис видалено.");
      await loadWorkspace();
    } catch(error) { toast(error.message,true); }
  }

  document.addEventListener("click",async event=>{
    const button=event.target.closest("[data-action], .nav-item[data-page]");
    if(!button) return;
    const action=button.dataset.action || "navigate";
    if(action==="navigate") {showPage(button.dataset.page);return;}
    if(action==="refresh") {await refreshWorkspace();return;}
    if(action==="copy-user-id") {
      try{await navigator.clipboard.writeText(state.user.id);toast("User ID скопійовано.");}
      catch{toast("Не вдалося скопіювати. Виділи UUID вручну.",true);}
      return;
    }
    if(action==="copy-pages-url") {
      try{await navigator.clipboard.writeText("https://vdmm-101010.github.io/WaT-Voice-Library/");toast("Адресу скопійовано.");}
      catch{toast("Не вдалося скопіювати адресу.",true);}
      return;
    }
    if(action==="import-catalog") {button.disabled=true;await importCatalog();button.disabled=false;return;}
    if(action==="catalog-status") {await setCatalogStatus([button.dataset.id],button.dataset.status);return;}
    if(action==="approve-selected") {await setCatalogStatus([...state.selectedCatalog],"approved");return;}
    if(action==="clear-selection") {state.selectedCatalog.clear();renderPage();return;}
    if(action==="choose-voice-language") {state.voiceLanguage=button.dataset.language;renderPage();return;}
    if(action==="test-voice") {await testVoice();return;}
    if(action==="save-voice") {await saveVoice();return;}
    if(action==="disable-voice") {
      if(!confirm("Вимкнути голос для цієї мови?")) return;
      try{await invokeAdmin("voices.disable",{language_code:button.dataset.language});toast("Голос вимкнено.");await loadWorkspace();}
      catch(error){toast(error.message,true);}
      return;
    }
    if(action==="select-all-approved") {
      const code=state.generationLanguage;
      state.catalog.filter(x=>x.language_code===code&&x.status==="approved").forEach(x=>state.selectedCatalog.add(x.catalog_id));
      renderPage();return;
    }
    if(action==="generate-selected") {button.disabled=true;await generateSelected();return;}
    if(action==="delete-sample") {await deleteSample(button.dataset.id);return;}
    if(action==="logout") {await state.client.auth.signOut();return;}
  });

  document.addEventListener("change",event=>{
    const t=event.target;
    if(t.matches("[data-select-id],[data-generate-id]")) {
      const id=t.dataset.selectId || t.dataset.generateId;
      if(t.checked) state.selectedCatalog.add(id); else state.selectedCatalog.delete(id);
      if(state.page==="catalog"||state.page==="generate") renderPage();
      return;
    }
    if(t.id==="catalogLangFilter") {state.catalogFilter.language=t.value;renderPage();}
    if(t.id==="catalogStatusFilter") {state.catalogFilter.status=t.value;renderPage();}
    if(t.id==="generationLanguage") {state.generationLanguage=t.value;state.selectedCatalog.clear();renderPage();}
    if(t.id==="voiceLanguageSelect") {state.voiceLanguage=t.value;renderPage();}
  });

  document.addEventListener("input",event=>{
    if(event.target.id==="catalogSearch") {
      state.catalogFilter.query=event.target.value;
      const position=event.target.selectionStart;
      renderPage();
      const input=$("#catalogSearch");
      input?.focus();
      input?.setSelectionRange(position,position);
    }
  });

  document.addEventListener("submit",async event=>{
    if(event.target.id==="authForm") {
      event.preventDefault();
      const email=$("#authEmail").value.trim();
      const password=$("#authPassword").value;
      const button=$("#signInBtn");
      button.disabled=true;setAuthMessage("Перевіряю облікові дані…");
      try {
        const {data,error}=await state.client.auth.signInWithPassword({email,password});
        if(error) throw error;
        state.session=data.session;state.user=data.user;
        renderShell();await loadWorkspace();
      } catch(error) {setAuthMessage(error.message||"Не вдалося увійти.",true);}
      finally {button.disabled=false;}
    }
    if(event.target.id==="catalogForm") {
      event.preventDefault();
      const form=new FormData(event.target);
      try {
        await invokeAdmin("catalog.add",{
          language_code:form.get("language_code"),item_type:form.get("item_type"),
          text:form.get("text"),translation_uk:form.get("translation_uk")
        });
        toast("Запис додано як чернетку.");
        await loadWorkspace();
      } catch(error) {toast(error.message,true);}
    }
  });

  function startResendCooldown(seconds=60) {
    state.resendCooldownUntil=Date.now()+seconds*1000;
    const button=$("#resendEmailBtn");
    if(!button) return;
    button.disabled=true;
    const update=()=>{
      const left=Math.max(0,Math.ceil((state.resendCooldownUntil-Date.now())/1000));
      button.textContent=left>0?("Повторно надіслати через "+left+" с"):"Надіслати лист підтвердження повторно";
      button.disabled=left>0;
      if(left>0) state.resendTimer=setTimeout(update,1000);
    };
    if(state.resendTimer) clearTimeout(state.resendTimer);
    update();
  }

  $("#signUpBtn").addEventListener("click",async()=>{
    const email=$("#authEmail").value.trim();
    const password=$("#authPassword").value;
    if(!email||password.length<8) return setAuthMessage("Введи email і пароль щонайменше з 8 символів.",true);
    const button=$("#signUpBtn");button.disabled=true;setAuthMessage("Створюю акаунт…");
    try {
      const {data,error}=await state.client.auth.signUp({
        email,password,
        options:{emailRedirectTo:window.location.href}
      });
      if(error) throw error;
      if(data.session) {
        state.session=data.session;state.user=data.user;
        renderShell();await loadWorkspace();
      } else {
        setAuthMessage("Акаунт уже створений. Підтверди email за посиланням у листі. Якщо листа немає, скористайся кнопкою нижче.");
        startResendCooldown(60);
      }
    } catch(error) {setAuthMessage(error.message||"Не вдалося створити акаунт.",true);}
    finally {button.disabled=false;}
  });

  $("#resendEmailBtn").addEventListener("click",async()=>{
    const email=$("#authEmail").value.trim();
    if(!email) return setAuthMessage("Спочатку введи email у поле вище.",true);
    if(Date.now()<state.resendCooldownUntil) return;
    const button=$("#resendEmailBtn");
    button.disabled=true;
    setAuthMessage("Надсилаю запит на повторне підтвердження…");
    try {
      const {error}=await state.client.auth.resend({
        type:"signup",
        email,
        options:{emailRedirectTo:window.location.href}
      });
      if(error) throw error;
      setAuthMessage("Supabase прийняв запит на повторне надсилання. Перевір «Уся пошта», «Спам» і «Промоакції».");
      startResendCooldown(60);
    } catch(error) {
      const message=error.message||"Не вдалося надіслати лист повторно.";
      setAuthMessage(message,true);
      const wait=Number(message.match(/after (\\d+) seconds?/i)?.[1]||60);
      startResendCooldown(Math.min(120,Math.max(60,wait)));
    }
  });

  $("#signOutBtn").addEventListener("click",async()=>{await state.client.auth.signOut();});
  $("#refreshBtn").addEventListener("click",refreshWorkspace);

  async function boot() {
    if(!window.supabase?.createClient) {
      setAuthMessage("Не завантажилася бібліотека Supabase. Перевір інтернет-з'єднання.",true);
      return;
    }
    if(!cfg.supabaseUrl || !cfg.supabasePublishableKey) {
      setAuthMessage("У config.js не вказано Supabase URL та publishable key.",true);
      return;
    }
    state.client=window.supabase.createClient(cfg.supabaseUrl,cfg.supabasePublishableKey,{
      auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}
    });
    const {data}=await state.client.auth.getSession();
    if(data.session) {
      state.session=data.session;state.user=data.session.user;
      renderShell();await loadWorkspace();
    } else renderAuth();

    state.client.auth.onAuthStateChange(async(_event,session)=>{
      state.session=session;state.user=session?.user||null;
      if(session) {renderShell();await loadWorkspace();}
      else {renderAuth();}
    });
  }

  document.addEventListener("DOMContentLoaded",boot);
})();