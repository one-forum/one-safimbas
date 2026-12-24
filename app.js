import { categories } from './model.js';
import { firebaseConfig } from './firebase-config.js';
import { createDemo } from './demo.js';

const $ = selector => document.querySelector(selector);
const dialog = $('#dialog');
const dialogBody = $('#dialog-body');
const feedStatus = $('#feed-status');
const posts = $('#posts');
const local = ['localhost','127.0.0.1'].includes(location.hostname);
const flags = new URLSearchParams(location.search);
let store;
let category = '';
let view = 'latest';
let cursor = null;
let feedRequest = 0;
let dialogRequest = 0;
let isModerator = false;
let pendingSave = null;
let toastTimer;
let reactions = new Map();
let activeThread = null;
let threadBackHash = '';
const inFlight = new Set();
const emptyReaction = {vote:0,saved:false};
const errors = {
  'auth/popup-closed-by-user':'Окно входа было закрыто.',
  'auth/popup-blocked':'Браузер заблокировал окно входа. Разрешите всплывающие окна.',
  'auth/unauthorized-domain':'Этот домен пока не добавлен в Firebase Authentication.',
  'auth/operation-not-allowed':'Этот способ входа пока не включён в Firebase.',
  'auth/invalid-credential':'Проверьте почту и пароль.',
  'auth/invalid-email':'Введите корректный адрес почты.',
  'auth/email-already-in-use':'На эту почту уже есть аккаунт. Выберите «Войти».',
  'auth/weak-password':'Пароль должен содержать минимум 6 символов.',
  'auth/too-many-requests':'Слишком много попыток. Попробуйте позже.',
  'permission-denied':'Действие недоступно. Проверьте права и настройки форума.',
  'unavailable':'Сервис временно недоступен. Попробуйте ещё раз.',
  'auth/network-request-failed':'Не удалось подключиться. Проверьте интернет.'
};

function node(tag,text,className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text,handler,className = '') {
  const element = node('button',text,className);
  element.type = 'button';
  element.addEventListener('click',handler);
  return element;
}

function message(error) {
  if (error.code) return errors[error.code] || 'Сервис не смог выполнить действие. Попробуйте ещё раз.';
  return error.message || 'Попробуйте ещё раз.';
}

function toast(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  toastTimer = setTimeout(() => { $('#toast').textContent = ''; },4500);
}

function setStatus(text) {
  feedStatus.textContent = text;
  feedStatus.hidden = !text;
}

function displayTime(value) {
  const time = typeof value?.toMillis === 'function' ? value.toMillis() : value;
  if (!time) return '';
  const minutes = Math.floor(Math.max(0,Date.now() - time) / 60000);
  if (!minutes) return 'только что';
  const relative = new Intl.RelativeTimeFormat('ru',{numeric:'auto'});
  if (minutes < 60) return relative.format(-minutes,'minute');
  if (minutes < 1440) return relative.format(-Math.floor(minutes / 60),'hour');
  return new Intl.DateTimeFormat('ru',{day:'numeric',month:'long',year:'numeric'}).format(time);
}

function categoryButtons() {
  const list = $('#categories');
  list.replaceChildren();
  for (const [id,label,icon] of [['','Все записи',''],...Object.entries(categories).map(([id,[label,icon]]) => [id,label,icon])]) {
    const chip = button([icon,label].filter(Boolean).join(' '),() => showFeed('latest',id,true),'category');
    chip.setAttribute('aria-pressed',String(view === 'latest' && id === category));
    list.append(chip);
  }
}

function authorMeta(item,withTags = false) {
  const meta = node('div',undefined,'meta');
  const avatar = node('span',Array.from(item.author)[0]?.toUpperCase(),'avatar');
  avatar.setAttribute('aria-hidden','true');
  meta.append(avatar,node('strong',item.author),node('span','·'),node('time',displayTime(item.publishedAt || item.createdAt)));
  if (withTags) {
    const tags = node('div',undefined,'tags');
    for (const id of item.tags) tags.append(node('span',categories[id]?.[0] ?? id,'tag'));
    meta.append(tags);
  }
  return meta;
}

function actions(post,inThread) {
  const bar = node('div',undefined,'post-actions');
  const votes = node('div',undefined,'votes');
  const reaction = reactions.get(post.id) || emptyReaction;
  const up = button('↑',() => changeReaction(post,1));
  const down = button('↓',() => changeReaction(post,-1));
  up.setAttribute('aria-label','Поднять');
  down.setAttribute('aria-label','Опустить');
  up.setAttribute('aria-pressed',String(reaction.vote === 1));
  down.setAttribute('aria-pressed',String(reaction.vote === -1));
  votes.append(up,node('span',post.score),down);
  bar.append(votes);
  if (!inThread) {
    const comments = button('◌ ' + post.comments,() => navigateThread(post.id));
    comments.setAttribute('aria-label','Комментарии: ' + post.comments);
    bar.append(comments);
  }
  const save = button((reaction.saved ? '▣ ' : '▢ ') + post.saves,() => changeReaction(post,'save'));
  save.setAttribute('aria-label',(reaction.saved ? 'Убрать из закладок' : 'Сохранить') + '. Сохранили: ' + post.saves);
  save.setAttribute('aria-pressed',String(reaction.saved));
  const share = button('↗',async () => {
    const link = new URL(location.href);
    link.hash = 'post=' + encodeURIComponent(post.id);
    try { await navigator.clipboard.writeText(link.href); toast('Ссылка скопирована.'); }
    catch { window.prompt('Ссылка на признание',link.href); }
  });
  share.setAttribute('aria-label','Скопировать ссылку');
  bar.append(save,share);
  if (isModerator && inThread) {
    bar.append(button('Скрыть запись',async event => {
      if (!confirm('Скрыть признание и его обсуждение из публичной ленты?')) return;
      await guarded(event.currentTarget,async () => { await store.hide(post.id); dialog.close(); await showFeed(view,category); toast('Признание скрыто.'); });
    }));
  }
  return bar;
}

function card(post,inThread = false) {
  const article = node('article',undefined,'post');
  article.dataset.postId = post.id;
  const title = node('h3');
  title.append(inThread ? node('span',post.title) : button(post.title,() => navigateThread(post.id),'post-title'));
  article.append(authorMeta(post,true),title,node('p',post.body,'post-text' + (inThread ? '' : ' excerpt')),actions(post,inThread));
  return article;
}

function patchActions(post,patch) {
  Object.assign(post,patch);
  if (activeThread?.post.id === post.id) Object.assign(activeThread.post,patch);
  for (const article of document.querySelectorAll('[data-post-id]')) {
    if (article.dataset.postId !== post.id) continue;
    article.querySelector('.post-actions').replaceWith(actions(post,dialog.contains(article)));
  }
}

async function changeReaction(post,action) {
  if (!store || inFlight.has(post.id)) return;
  if (action === 'save' && !store.account()) {
    pendingSave = post.id;
    openAuth();
    return;
  }
  inFlight.add(post.id);
  try {
    const {reaction,score,saves} = await store.react(post.id,action);
    reactions.set(post.id,reaction);
    patchActions(post,{score,saves});
    if (view === 'saved' && action === 'save' && !reaction.saved) await showFeed('saved');
  } catch (error) { toast(message(error)); }
  finally { inFlight.delete(post.id); }
}

async function syncReactions(items) {
  if (!items.length) return;
  const result = await store.reactions(items.map(item => item.id));
  for (const item of items) reactions.set(item.id,result.get(item.id) ?? emptyReaction);
}

async function loadFeed(append = false) {
  const request = ++feedRequest;
  const more = $('#more');
  if (!append) { cursor = null; posts.replaceChildren(); }
  more.hidden = true;
  if (!store) {
    setStatus('Форум ещё не подключён к Firebase.');
    return;
  }
  setStatus('Загружаем записи…');
  try {
    const page = view === 'saved' ? await store.saved(cursor) : await store.feed(category,cursor);
    if (request !== feedRequest) return;
    await syncReactions(page.items);
    if (request !== feedRequest) return;
    cursor = page.next;
    setStatus('');
    posts.append(...page.items.map(post => card(post)));
    if (!posts.querySelector('.post') && !cursor) posts.replaceChildren(node('p',view === 'saved' ? 'Пока нет сохранённых признаний.' : 'Здесь пока нет признаний. Можете написать первое.','empty'));
    more.hidden = !cursor;
  } catch (error) {
    if (request !== feedRequest) return;
    setStatus(message(error));
    more.hidden = !cursor;
  }
}

function showFeed(nextView,nextCategory = '',scroll = false) {
  view = nextView;
  category = nextCategory;
  $('#feed-title').textContent = view === 'saved' ? 'Закладки' : categories[category]?.[0] ?? 'Новейшие';
  categoryButtons();
  if (scroll) {
    $('#feed').scrollIntoView();
    $('#feed-title').focus({preventScroll:true});
  }
  return loadFeed();
}

function openDialog(title) {
  dialogRequest++;
  activeThread = null;
  $('#dialog-title').textContent = title;
  dialogBody.replaceChildren();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}

function guarded(control,work,errorBox) {
  if (control?.disabled) return Promise.resolve();
  if (control) control.disabled = true;
  if (errorBox) errorBox.textContent = '';
  return Promise.resolve().then(work).catch(error => {
    if (errorBox) errorBox.textContent = message(error);
    else toast(message(error));
  }).finally(() => { if (control) control.disabled = false; });
}

function textAuthor(form) {
  const name = form.elements.author.value.trim();
  const size = Array.from(name).length;
  if (size < 2 || size > 20) throw new Error('В псевдониме должно быть от 2 до 20 символов.');
  return name;
}

function openCompose() {
  openDialog('Написать признание');
  dialogBody.innerHTML = `
    <form>
      <label>Псевдоним<input name="author" required minlength="2" maxlength="40" autocomplete="off"></label>
      <p class="form-note">От 2 до 20 символов. Псевдонимы могут совпадать.</p>
      <label>Заголовок<input name="title" required maxlength="120"></label>
      <label>История<textarea name="story" required maxlength="4000" rows="5"></textarea></label>
      <fieldset><legend>Категории · от 1 до 4</legend><div class="category-list"></div></fieldset>
      <p class="form-note">Соблюдайте законодательство РФ и правила форума. Материал может отправиться на проверку.</p>
      <p class="error" role="alert"></p>
      <div class="form-actions"><button class="primary" type="submit">Опубликовать</button></div>
    </form>`;
  const form = dialogBody.querySelector('form');
  for (const [id,[label]] of Object.entries(categories)) {
    const option = node('label',undefined,'category');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'tags';
    checkbox.value = id;
    option.append(checkbox,label);
    form.querySelector('fieldset .category-list').append(option);
  }
  form.addEventListener('submit',event => {
    event.preventDefault();
    guarded(event.submitter,async () => {
      const author = textAuthor(form);
      const title = form.elements.title.value.trim();
      const body = form.elements.story.value.trim();
      const tags = new FormData(form).getAll('tags');
      if (!title || !body) throw new Error('Добавьте заголовок и историю.');
      if (tags.length < 1 || tags.length > 4) throw new Error('Выберите от одной до четырёх категорий.');
      const result = await store.submitPost({author,title,body,tags});
      if (result.status === 'pending') {
        openDialog('Признание на проверке');
        dialogBody.append(node('p','Запись появится в ленте после одобрения модератором.'));
      } else {
        dialog.close();
        await showFeed('latest','',true);
        toast('Признание опубликовано.');
      }
    },form.querySelector('.error'));
  });
}

async function updateAccount() {
  $('#account').textContent = store.account() ? 'Аккаунт' : 'Войти';
  try { isModerator = await store.isModerator(); }
  catch { isModerator = false; }
  $('#mod-nav').hidden = !isModerator;
}

async function finishAuth() {
  const bookmark = pendingSave;
  pendingSave = null;
  dialog.close();
  await updateAccount();
  if (bookmark) {
    const post = await store.post(bookmark);
    if (post) {
      const existing = (await store.reactions([bookmark])).get(bookmark);
      if (!existing?.saved) {
        const {reaction} = await store.react(bookmark,'save');
        reactions.set(bookmark,reaction);
      }
      toast('Признание в закладках.');
    }
  }
  await showFeed(view,category);
}

function openAuth() {
  openDialog(store.account() ? 'Аккаунт' : 'Вход на форум');
  if (store.account()) {
    dialogBody.append(node('p',store.account().email || 'Вход выполнен','post-text'),
      button('Выйти',event => guarded(event.currentTarget,async () => {
        await store.logout();
        dialog.close();
        await updateAccount();
        await showFeed('latest');
      }),'outline'));
    return;
  }
  if (store.demo) {
    dialogBody.append(node('p','Режим просмотра. Демонстрационный вход откроет закладки и очередь модерации.','post-text'),
      button('Войти в демо',event => guarded(event.currentTarget,async () => {
        await store.google();
        await finishAuth();
      }),'primary'));
    return;
  }
  dialogBody.innerHTML = `
    <form>
      <label>Электронная почта<input type="email" name="email" required autocomplete="email"></label>
      <label>Пароль<input type="password" name="password" required minlength="6" autocomplete="current-password"></label>
      <p class="error" role="alert"></p>
      <div class="form-actions">
        <button class="primary" type="submit" value="login">Войти</button>
        <button class="outline" type="submit" value="register">Регистрация</button>
        <button class="outline" type="button" id="google">Через Google</button>
        <button class="outline" type="button" id="reset">Сбросить пароль</button>
      </div>
    </form>`;
  const form = dialogBody.querySelector('form');
  const errorBox = form.querySelector('.error');
  form.addEventListener('submit',event => {
    event.preventDefault();
    guarded(event.submitter,async () => {
      await store.login(form.elements.email.value.trim(),form.elements.password.value,event.submitter?.value === 'register');
      await finishAuth();
    },errorBox);
  });
  $('#google').addEventListener('click',event => guarded(event.currentTarget,async () => {
    await store.google();
    await finishAuth();
  },errorBox));
  $('#reset').addEventListener('click',event => {
    if (!form.elements.email.reportValidity()) return;
    guarded(event.currentTarget,async () => {
      await store.reset(form.elements.email.value.trim());
      toast('Если эта почта зарегистрирована, на неё придёт ссылка.');
    },errorBox);
  });
}

function navigateThread(id) {
  threadBackHash = location.hash.startsWith('#post=') ? '' : location.hash;
  location.hash = 'post=' + encodeURIComponent(id);
}

function renderComments(thread) {
  const descendants = new Map();
  const ids = new Set(thread.comments.map(comment => comment.id));
  for (const comment of thread.comments) {
    const parent = ids.has(comment.parentId) ? comment.parentId : '';
    if (!descendants.has(parent)) descendants.set(parent,[]);
    descendants.get(parent).push(comment);
  }
  const stack = (descendants.get('') || []).map(item => ({item,depth:0,parent:''})).reverse();
  const fragment = document.createDocumentFragment();
  while (stack.length) {
    const {item,depth,parent} = stack.pop();
    const comment = node('article',undefined,'comment');
    if (depth) comment.dataset.depth = depth;
    comment.style.setProperty('--indent',Math.min(depth,4) * 16 + 'px');
    comment.append(authorMeta(item));
    if (parent) comment.append(node('p','Ответ для ' + parent,'parent-note'));
    comment.append(node('p',item.body),button('Ответить',() => {
      thread.replyTo = item.id;
      thread.replyName = item.author;
      renderReplyTarget(thread);
      thread.form.elements.story.focus();
    },'reply'));
    fragment.append(comment);
    const children = descendants.get(item.id) || [];
    for (const child of children.slice().reverse()) stack.push({item:child,depth:depth + 1,parent:item.author});
  }
  if (!thread.comments.length) fragment.append(node('p','Пока нет комментариев.','muted'));
  thread.list.replaceChildren(fragment);
  thread.more.hidden = !thread.cursor;
}

function renderReplyTarget(thread) {
  thread.target.replaceChildren();
  if (thread.replyTo) thread.target.append(node('span','Ответ для ' + thread.replyName),
    button('Отменить',() => { thread.replyTo = ''; thread.replyName = ''; renderReplyTarget(thread); },'reply'));
}

async function loadComments(thread,append = false) {
  const revision = ++thread.revision;
  try {
    const page = await store.comments(thread.post.id,append ? thread.cursor : null);
    if (activeThread !== thread || revision !== thread.revision) return;
    thread.comments = append ? [...thread.comments,...page.items] : page.items;
    thread.cursor = page.next;
    thread.commentStatus.textContent = '';
    renderComments(thread);
  } catch (error) {
    if (activeThread === thread && revision === thread.revision) thread.commentStatus.textContent = message(error);
  }
}

async function openThread(id) {
  openDialog('Обсуждение');
  const request = dialogRequest;
  dialogBody.append(node('p','Загружаем признание…','muted'));
  try {
    const post = await store.post(id);
    if (!post) throw new Error('Признание недоступно или ещё на проверке.');
    await syncReactions([post]);
    if (request !== dialogRequest || !dialog.open) return;
    const heading = node('h3','Комментарии','thread-title');
    const list = node('div',undefined,'comments');
    const status = node('p','Загружаем комментарии…','form-note');
    const more = button('Загрузить ещё ответы',event => guarded(event.currentTarget,() => loadComments(thread,true)),'outline more');
    more.hidden = true;
    const form = node('form',undefined,'comment-form');
    form.innerHTML = `<div class="reply-target"></div>
      <label>Псевдоним<input name="author" minlength="2" maxlength="40" autocomplete="off" required></label>
      <label>Комментарий<textarea name="story" required maxlength="1600" rows="2"></textarea></label>
      <p class="error" role="alert"></p>
      <div class="form-actions"><button class="primary" type="submit">Отправить</button></div>`;
    const thread = {post,list,form,more,target:form.querySelector('.reply-target'),commentStatus:status,
      replyTo:'',replyName:'',comments:[],cursor:null,revision:0};
    activeThread = thread;
    dialogBody.replaceChildren(card(post,true),heading,status,list,more,form);
    form.addEventListener('submit',event => {
      event.preventDefault();
      guarded(event.submitter,async () => {
        const author = textAuthor(form);
        const body = form.elements.story.value.trim();
        if (!body) throw new Error('Напишите комментарий.');
        const result = await store.submitComment(post.id,{author,body,parentId:thread.replyTo});
        form.elements.story.value = '';
        thread.replyTo = ''; thread.replyName = '';
        renderReplyTarget(thread);
        if (result.status === 'pending') toast('Комментарий отправлен на проверку.');
        else {
          post.comments++;
          patchActions(post,{comments:post.comments});
          await loadComments(thread);
          toast('Комментарий опубликован.');
        }
      },form.querySelector('.error'));
    });
    await loadComments(thread);
  } catch (error) {
    if (request === dialogRequest) dialogBody.replaceChildren(node('p',message(error),'error'));
  }
}

async function openModeration() {
  openDialog('Очередь модерации');
  const request = dialogRequest;
  dialogBody.append(node('p','Загружаем очередь…','muted'));
  try {
    const items = await store.pending();
    if (request !== dialogRequest || !dialog.open) return;
    dialogBody.replaceChildren();
    if (!items.length) dialogBody.append(node('p','Очередь пуста.','empty'));
    for (const item of items) {
      const review = node('article',undefined,'review');
      review.append(node('h3',item.title || 'Комментарий'),authorMeta(item),node('p',item.body));
      const controls = node('div',undefined,'form-actions');
      for (const [status,label,style] of [['public','Одобрить','primary'],['rejected','Отклонить','outline']]) {
        controls.append(button(label,event => guarded(event.currentTarget,async () => {
          await store.moderate(item,status);
          await openModeration();
          await loadFeed();
        }),style));
      }
      review.append(controls);
      dialogBody.append(review);
    }
  } catch (error) {
    if (request === dialogRequest) dialogBody.replaceChildren(node('p',message(error),'error'));
  }
}

async function readHash() {
  if (!store) return;
  if (!location.hash.startsWith('#post=')) {
    if (activeThread) dialog.close();
    return;
  }
  let id;
  try { id = decodeURIComponent(location.hash.slice(6)); } catch { return; }
  if (/^[A-Za-z0-9_-]{1,60}$/.test(id)) await openThread(id);
}

dialog.addEventListener('close',() => {
  dialogRequest++;
  activeThread = null;
  pendingSave = null;
  if (location.hash.startsWith('#post=')) history.replaceState(null,'',threadBackHash || location.pathname + location.search);
});
dialog.querySelector('[data-close]').addEventListener('click',() => dialog.close());
window.addEventListener('hashchange',readHash);
$('#refresh').addEventListener('click',() => loadFeed());
$('#more').addEventListener('click',() => loadFeed(true));
document.addEventListener('click',event => {
  const command = event.target.closest('[data-nav]')?.dataset.nav;
  if (!command) return;
  if (command === 'latest') { showFeed('latest','',true); return; }
  if (!store) { toast('Форум ещё не подключён к Firebase.'); return; }
  if (command === 'compose') openCompose();
  if (command === 'account') openAuth();
  if (command === 'moderation' && isModerator) openModeration();
  if (command === 'saved') {
    if (store.account()) showFeed('saved','',true);
    else openAuth();
  }
});

async function start() {
  categoryButtons();
  try {
    const emulator = local && flags.has('emulator');
    if (flags.has('demo') || (local && !firebaseConfig && !emulator)) {
      store = createDemo();
      $('#mode-label').textContent = 'Демо · данные в этом браузере';
    } else if (firebaseConfig || emulator) {
      const {createFirebase} = await import('./firebase-store.js');
      store = await createFirebase(emulator ? {projectId:'demo-one-safimbas',apiKey:'demo-api-key',appId:'demo-app'} : firebaseConfig,emulator);
    }
    if (store) await updateAccount();
    await loadFeed();
    await readHash();
  } catch (error) {
    setStatus(message(error));
  }
}

start();
