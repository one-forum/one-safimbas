import { categories, pageSize } from './model.js?v=5';
import { firebaseConfig } from './firebase-config.js?v=8';
import { createDemo } from './demo.js?v=5';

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
let bookmarkKey;
let bookmarks = [];
let toastTimer;
let reactions = new Map();
let activeThread = null;
let threadDialog = false;
let threadBackHash = '';
const inFlight = new Set();
const emptyReaction = {vote:0};
const errors = {
  'auth/invalid-email':'Проверьте адрес почты владельца.',
  'auth/invalid-action-code':'Ссылка недействительна или уже использована. Запросите новую.',
  'auth/expired-action-code':'Срок действия ссылки истёк. Запросите новую.',
  'auth/invalid-credential':'Проверьте, что введён тот же адрес, на который пришла ссылка.',
  'auth/too-many-requests':'Слишком много попыток. Попробуйте позже.',
  'auth/unauthorized-domain':'Этот домен пока не добавлен в Firebase Authentication.',
  'auth/unauthorized-continue-uri':'Этот домен пока не добавлен в Firebase Authentication.',
  'auth/operation-not-allowed':'Этот способ входа пока не включён в Firebase.',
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
  for (const [id,label] of [['','Все записи'],...Object.entries(categories)]) {
    const chip = button(label,() => showFeed('latest',id,true),'category');
    chip.setAttribute('aria-pressed',String(view === 'latest' && id === category));
    list.append(chip);
  }
}

function authorMeta(item,withTags = false) {
  const meta = node('div',undefined,'meta');
  const avatar = node('span',Array.from(item.author)[0]?.toUpperCase(),'avatar');
  avatar.setAttribute('aria-hidden','true');
  meta.append(avatar,node('strong',item.author),node('span','·'),node('time',displayTime(item.publishedAt || item.createdAt)));
  if (item.example) meta.append(node('span','Демо-пример','tag'));
  if (withTags) {
    const tags = node('div',undefined,'tags');
    for (const id of item.tags) tags.append(node('span',categories[id] ?? id,'tag'));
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
    const comments = button('◌ ' + post.comments,() => navigateThread(post));
    comments.setAttribute('aria-label','Комментарии: ' + post.comments);
    bar.append(comments);
  }
  const saved = bookmarks.includes(post.id);
  const save = button(saved ? '▣ В закладках' : '▢ Сохранить',() => toggleBookmark(post));
  save.setAttribute('aria-label',saved ? 'Убрать из закладок' : 'Сохранить в закладки');
  save.setAttribute('aria-pressed',String(saved));
  const share = button('↗ Скопировать ссылку',async () => {
    const link = new URL(location.href);
    link.search = store.demo ? '?demo=1' : '';
    link.hash = postHash(post);
    try { await navigator.clipboard.writeText(link.href); toast('Ссылка скопирована.'); }
    catch { window.prompt('Ссылка на признание',link.href); }
  });
  share.setAttribute('aria-label','Скопировать ссылку');
  bar.append(save,share);
  if (isModerator) {
    bar.append(button('Удалить навсегда',event => {
      if (!confirm('Удалить признание, включая комментарии? Восстановить его будет нельзя.')) return;
      guarded(event.currentTarget,async () => {
        await store.removePost(post.id);
        if (inThread) dialog.close();
        await loadFeed();
        toast(post.number ? 'Признание #' + post.number + ' удалено.' : 'Признание удалено.');
      });
    },'delete-post'));
  }
  return bar;
}

function card(post,inThread = false) {
  const article = node('article',undefined,'post');
  article.dataset.postId = post.id;
  const title = node('h3');
  title.append(inThread ? node('span',post.title) : button(post.title,() => navigateThread(post),'post-title'));
  const meta = authorMeta(post,true);
  if (post.number) {
    const reference = node('a','#' + post.number,'post-number');
    reference.href = postHash(post);
    if (!inThread) reference.addEventListener('click',event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigateThread(post);
    });
    meta.prepend(reference);
  }
  article.append(meta,title,node('p',post.body,'post-text' + (inThread ? '' : ' excerpt')),actions(post,inThread));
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
  inFlight.add(post.id);
  try {
    const {reaction,score} = await store.react(post.id,action);
    reactions.set(post.id,reaction);
    patchActions(post,{score});
  } catch (error) { toast(message(error)); }
  finally { inFlight.delete(post.id); }
}

function loadBookmarks() {
  try {
    const raw = localStorage.getItem(bookmarkKey);
    const ids = raw === null && store.demo ? store.legacyBookmarks() : JSON.parse(raw);
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string'))] : [];
  } catch {
    return [];
  }
}

async function toggleBookmark(post) {
  const saved = bookmarks.includes(post.id);
  const next = saved ? bookmarks.filter(id => id !== post.id) : [post.id,...bookmarks];
  try {
    localStorage.setItem(bookmarkKey,JSON.stringify(next));
  } catch {
    toast('Браузер не разрешил сохранить закладку.');
    return;
  }
  bookmarks = next;
  patchActions(post,{});
  if (view === 'saved') await loadFeed();
  toast(saved ? 'Закладка удалена.' : 'Сохранено в этом браузере.');
}

async function bookmarkPage(offset = 0) {
  const ids = bookmarks.slice(offset,offset + pageSize);
  const items = await Promise.all(ids.map(async id => {
    try { return await store.post(id); }
    catch (error) {
      if (error.code === 'permission-denied') return null;
      throw error;
    }
  }));
  const nextOffset = offset + ids.length;
  return {items:items.filter(Boolean),next:nextOffset < bookmarks.length ? nextOffset : null};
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
    const page = view === 'saved' ? await bookmarkPage(cursor ?? 0) : await store.feed(category,cursor);
    if (request !== feedRequest) return;
    await syncReactions(page.items);
    if (request !== feedRequest) return;
    cursor = page.next;
    setStatus(view === 'saved' ? 'Закладки хранятся в этом браузере.' : '');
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
  $('#feed-title').textContent = view === 'saved' ? 'Закладки' : categories[category] ?? 'Новейшие';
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
  dialog.classList.remove('discussion');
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
  for (const [id,label] of Object.entries(categories)) {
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
  try { isModerator = await store.isModerator(); }
  catch { isModerator = false; }
}

function ownerAddress() {
  const url = new URL(location.pathname,location.origin);
  url.hash = 'moderator';
  return url;
}

function openModeratorLogin(emailLink) {
  openDialog('Вход владельца');
  const form = node('form');
  form.innerHTML = `
    <label>Почта владельца<input type="email" name="email" autocomplete="email" required></label>
    <p class="error" role="alert"></p>
    <p class="form-note" role="status" hidden></p>
    <div class="form-actions"><button class="primary" type="submit"></button></div>`;
  form.querySelector('button').textContent = emailLink ? 'Подтвердить вход' : 'Отправить ссылку для входа';
  dialogBody.append(node('p',emailLink ? 'Укажите адрес, на который пришла ссылка.'
    : 'Вход по одноразовой ссылке из письма. Доступ к очереди есть только у владельца.','post-text'),form);
  form.addEventListener('submit',event => {
    event.preventDefault();
    const errorBox = form.querySelector('[role=alert]');
    const note = form.querySelector('[role=status]');
    const email = form.elements.email.value.trim();
    guarded(event.submitter,async () => {
      note.hidden = true;
      if (!emailLink) {
        const returnUrl = ownerAddress();
        returnUrl.searchParams.set('owner','1');
        await store.sendOwnerLink(email,returnUrl.href);
        note.textContent = 'Проверьте почту и откройте ссылку из письма. Затем снова введите свой адрес.';
        note.hidden = false;
        return;
      }
      await store.finishOwnerLogin(email,emailLink);
      history.replaceState(null,'',ownerAddress());
      await updateAccount();
      if (!isModerator) {
        await store.logout();
        openModeratorLogin();
        dialogBody.querySelector('[role=alert]').textContent = 'Этот адрес не имеет доступа к модерации.';
        return;
      }
      await loadFeed();
      await openModeration();
    },errorBox);
  });
  if (emailLink) form.append(button('Запросить новую ссылку',() => {
    history.replaceState(null,'',ownerAddress());
    openModeratorLogin();
  },'outline'));
}

function postHash(post) {
  return post.number ? '#' + post.number : '#post=' + encodeURIComponent(post.id);
}

function isPostHash(hash) {
  return /^#[1-9]\d{0,15}$/.test(hash) || hash.startsWith('#post=');
}

function navigateThread(post) {
  threadBackHash = isPostHash(location.hash) ? '' : location.hash;
  const hash = postHash(post);
  if (location.hash === hash) readHash();
  else location.hash = hash;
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
    comment.style.setProperty('--depth',Math.min(depth,3));
    comment.append(authorMeta(item));
    if (parent) comment.append(node('p','Ответ для ' + parent,'parent-note'));
    const reply = button('Ответить',() => {
      thread.replyTo = item.id;
      thread.replyName = item.author;
      renderReplyTarget(thread);
      thread.form.elements.story.focus({preventScroll:true});
      thread.form.scrollIntoView({block:'nearest'});
    },'reply');
    const controls = node('div',undefined,'comment-controls');
    const rating = node('div',undefined,'comment-rating');
    const score = node('span',item.score ?? 0,'comment-score');
    score.setAttribute('aria-live','polite');
    const vote = async direction => {
      if (thread.voting.has(item.id)) return;
      thread.voting.add(item.id);
      try {
        Object.assign(item,await store.reactComment(thread.post.id,item.id,direction));
        score.textContent = item.score;
        up.setAttribute('aria-pressed',String(item.vote === 1));
        down.setAttribute('aria-pressed',String(item.vote === -1));
      } catch (error) { toast(message(error)); }
      finally { thread.voting.delete(item.id); }
    };
    const up = button('↑',() => vote(1),'reply');
    const down = button('↓',() => vote(-1),'reply');
    up.setAttribute('aria-label','Поднять комментарий');
    down.setAttribute('aria-label','Опустить комментарий');
    up.setAttribute('aria-pressed',String(item.vote === 1));
    down.setAttribute('aria-pressed',String(item.vote === -1));
    rating.append(up,score,down);
    controls.append(rating,reply);
    comment.append(node('p',item.body),controls);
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

async function openThread(id,number) {
  openDialog('Обсуждение');
  dialog.classList.add('discussion');
  threadDialog = true;
  const request = dialogRequest;
  dialogBody.append(node('p','Загружаем признание…','muted'));
  try {
    const post = number ? await store.numberedPost(number) : await store.post(id);
    if (!post) throw new Error(number ? 'Признание #' + number + ' не найдено.' : 'Признание недоступно.');
    if (post.status === 'deleted') throw new Error('Признание #' + number + ' удалено.');
    await syncReactions([post]);
    if (request !== dialogRequest || !dialog.open) return;
    const heading = node('h3','Комментарии','thread-title');
    const list = node('div',undefined,'comments');
    const status = node('p','Загружаем комментарии…','form-note');
    const more = button('Загрузить ещё ответы',event => guarded(event.currentTarget,() => loadComments(thread,true)),'outline more');
    more.hidden = true;
    const form = node('form',undefined,'comment-form');
    form.innerHTML = `<h4 class="composer-title">Оставить комментарий</h4><div class="reply-target"></div>
      <label>Псевдоним<input name="author" minlength="2" maxlength="40" autocomplete="off" required></label>
      <p class="form-note">От 2 до 20 символов.</p>
      <label>Комментарий<textarea name="story" required maxlength="1600" rows="2"></textarea></label>
      <p class="error" role="alert"></p>
      <div class="form-actions"><button class="primary" type="submit">Отправить</button></div>`;
    const thread = {post,list,form,more,target:form.querySelector('.reply-target'),commentStatus:status,
      replyTo:'',replyName:'',comments:[],cursor:null,revision:0,voting:new Set()};
    activeThread = thread;
    dialogBody.replaceChildren(card(post,true),heading,form,status,list,more);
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
    const [items,deleting] = await Promise.all([store.pending(),store.deleting()]);
    if (request !== dialogRequest || !dialog.open) return;
    dialogBody.replaceChildren();
    if (!store.demo) {
      dialogBody.append(button('Выйти из модерации',event => guarded(event.currentTarget,async () => {
        await store.logout();
        await updateAccount();
        dialog.close();
        await loadFeed();
      }),'outline'));
    }
    if (!items.length) dialogBody.append(node('p','Очередь пуста.','empty'));
    for (const post of deleting) {
      const notice = node('article',undefined,'review');
      notice.append(node('p',post.number ? 'Признание #' + post.number + ' удаляется.' : 'Признание удаляется.'),
        button('Завершить удаление',event => guarded(event.currentTarget,async () => {
          await store.removePost(post.id);
          await openModeration();
          await loadFeed();
        }),'outline'));
      dialogBody.append(notice);
    }
    for (const item of items) {
      const review = node('article',undefined,'review');
      review.append(node('h3',item.title || 'Комментарий'),authorMeta(item),node('p',item.body));
      const controls = node('div',undefined,'form-actions');
      for (const [status,label,style] of [['public','Опубликовать','primary'],['rejected','Отклонить','outline']]) {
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
  const emailLink = store.isOwnerEmailLink?.(location.href) ? location.href : null;
  const ownerPage = location.hash === '#moderator' || new URLSearchParams(location.search).has('moderator');
  if (emailLink || ownerPage) {
    if (emailLink) openModeratorLogin(emailLink);
    else if (isModerator) await openModeration();
    else if (!store.demo) openModeratorLogin();
    return;
  }
  if (!isPostHash(location.hash)) {
    if (threadDialog) dialog.close();
    return;
  }
  if (!location.hash.startsWith('#post=')) {
    const number = Number(location.hash.slice(1));
    if (Number.isSafeInteger(number)) await openThread(null,number);
    return;
  }
  let id;
  try { id = decodeURIComponent(location.hash.slice(6)); } catch { return; }
  if (/^[A-Za-z0-9_-]{1,60}$/.test(id)) await openThread(id);
}

dialog.addEventListener('close',() => {
  dialogRequest++;
  activeThread = null;
  threadDialog = false;
  if (isPostHash(location.hash)) history.replaceState(null,'',threadBackHash || location.pathname + location.search);
  if (location.hash === '#moderator' || store?.isOwnerEmailLink?.(location.href) ||
      new URLSearchParams(location.search).has('moderator')) {
    history.replaceState(null,'',location.pathname + (store?.demo ? '?demo=1' : ''));
  }
  threadBackHash = '';
});
dialog.querySelector('[data-close]').addEventListener('click',() => dialog.close());
window.addEventListener('hashchange',readHash);
window.addEventListener('storage',event => {
  if (event.key !== bookmarkKey && event.key !== null) return;
  bookmarks = loadBookmarks();
  if (store) loadFeed();
});
$('#refresh').addEventListener('click',() => loadFeed());
$('#more').addEventListener('click',() => loadFeed(true));
document.addEventListener('click',event => {
  const command = event.target.closest('[data-nav]')?.dataset.nav;
  if (!command) return;
  if (command === 'latest') { showFeed('latest','',true); return; }
  if (!store) { toast('Форум ещё не подключён к Firebase.'); return; }
  if (command === 'compose') openCompose();
  if (command === 'saved') showFeed('saved','',true);
});

async function start() {
  categoryButtons();
  try {
    const emulator = local && flags.has('emulator');
    if (flags.has('demo') || (!firebaseConfig && !emulator)) {
      store = createDemo(flags.has('moderator') || location.hash === '#moderator');
      $('#mode-label').textContent = 'Демо · данные в этом браузере';
    } else if (firebaseConfig || emulator) {
      const {createFirebase} = await import('./firebase-store.js?v=8');
      store = await createFirebase(emulator ? {projectId:'demo-one-safimbas',apiKey:'demo-api-key',appId:'demo-app'} : firebaseConfig,emulator);
    }
    if (store) {
      bookmarkKey = 'one-safimbas-bookmarks:' + (store.demo ? 'demo' : firebaseConfig?.projectId ?? 'emulator');
      bookmarks = loadBookmarks();
      await updateAccount();
    }
    await loadFeed();
    await readHash();
  } catch (error) {
    setStatus(message(error));
  }
}

start();
