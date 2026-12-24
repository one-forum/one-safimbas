import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInAnonymously, signInWithPopup, linkWithPopup,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, linkWithCredential,
  EmailAuthProvider, sendPasswordResetEmail, signOut, signInWithCredential, connectAuthEmulator
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
  getFirestore, collection, collectionGroup, doc, getDoc, getDocs, setDoc, runTransaction,
  writeBatch, query, where, orderBy, limit, startAfter, serverTimestamp, increment,
  connectFirestoreEmulator
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { pageSize, commentPageSize, reviewStatus } from './model.js';

export async function createFirebase(config, emulator = false) {
  const app = initializeApp(config);
  const auth = getAuth(app);
  const db = getFirestore(app);
  if (emulator) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', {disableWarnings:true});
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
  await auth.authStateReady();

  const posts = collection(db, 'posts');
  const postRef = id => doc(posts,id);
  const thread = id => collection(postRef(id),'thread');
  const reactionList = uid => collection(db,'users',uid,'reactions');
  const reactionRef = (uid,id) => doc(reactionList(uid),id);
  const moderator = uid => doc(db,'moderators',uid);
  const emptyReaction = {vote:0,saved:false};
  const asRow = snapshot => ({id:snapshot.id,...snapshot.data()});
  const account = () => auth.currentUser?.isAnonymous === false ? auth.currentUser : null;
  let guestRequest;
  async function writer() {
    if (auth.currentUser) return auth.currentUser;
    guestRequest ??= signInAnonymously(auth).finally(() => { guestRequest = null; });
    return (await guestRequest).user;
  }
  async function page(base, filters, order, cursor, size) {
    const constraints = [...filters,order];
    if (cursor) constraints.push(startAfter(cursor));
    const snapshot = await getDocs(query(base,...constraints,limit(size)));
    return {docs:snapshot.docs, next:snapshot.size === size ? snapshot.docs.at(-1) : null};
  }
  async function loadPost(id) {
    const snapshot = await getDoc(postRef(id));
    return snapshot.exists() && snapshot.data().status === 'public' ? asRow(snapshot) : null;
  }
  function addCommentCount(batch, postId, commentId) {
    batch.update(postRef(postId), {comments:increment(1),lastCommentId:commentId});
  }

  return {
    demo:false, account,
    async isModerator() {
      return !!account() && (await getDoc(moderator(account().uid))).exists();
    },
    async login(email,password,register) {
      if (!register) return signInWithEmailAndPassword(auth,email,password);
      if (auth.currentUser?.isAnonymous) {
        return linkWithCredential(auth.currentUser,EmailAuthProvider.credential(email,password));
      }
      return createUserWithEmailAndPassword(auth,email,password);
    },
    async google() {
      const provider = new GoogleAuthProvider();
      if (auth.currentUser?.isAnonymous) {
        try { return await linkWithPopup(auth.currentUser,provider); }
        catch (error) {
          if (error.code === 'auth/credential-already-in-use') {
            const credential = GoogleAuthProvider.credentialFromError(error);
            if (credential) return signInWithCredential(auth,credential);
          }
          throw error;
        }
      }
      return signInWithPopup(auth,provider);
    },
    logout:() => signOut(auth),
    reset:email => sendPasswordResetEmail(auth,email),
    async feed(category,cursor) {
      const filters = [where('status','==','public')];
      if (category) filters.push(where('tags','array-contains',category));
      const {docs,next} = await page(posts,filters,orderBy('publishedAt','desc'),cursor,pageSize);
      return {items:docs.map(asRow),next};
    },
    post:loadPost,
    async reactions(ids) {
      const uid = auth.currentUser?.uid;
      if (!uid) return new Map();
      return new Map(await Promise.all(ids.map(async id => {
        const snapshot = await getDoc(reactionRef(uid,id));
        return [id,snapshot.data() ?? emptyReaction];
      })));
    },
    async react(id,action) {
      if (action === 'save' && !account()) throw new Error('Войдите, чтобы сохранить признание.');
      const user = await writer();
      return runTransaction(db,async transaction => {
        const reference = reactionRef(user.uid,id);
        const post = await transaction.get(postRef(id));
        const reaction = await transaction.get(reference);
        if (!post.exists() || post.data().status !== 'public') throw new Error('Признание недоступно.');
        const before = reaction.data() ?? emptyReaction;
        const after = {...before};
        if (action === 'save') after.saved = !before.saved;
        else after.vote = before.vote === action ? 0 : action;
        const score = post.data().score + after.vote - before.vote;
        const saves = post.data().saves + Number(after.saved) - Number(before.saved);
        transaction.set(reference,after);
        transaction.update(postRef(id),{score,saves});
        return {reaction:after,score,saves};
      });
    },
    async saved(cursor) {
      const uid = account()?.uid;
      if (!uid) throw new Error('Войдите, чтобы открыть закладки.');
      const {docs,next} = await page(reactionList(uid),[where('saved','==',true)],orderBy('__name__'),cursor,pageSize);
      const items = await Promise.all(docs.map(async entry => {
        try { return await loadPost(entry.id); }
        catch (error) {
          if (error.code === 'permission-denied') return null;
          throw error;
        }
      }));
      return {items:items.filter(Boolean),next};
    },
    async submitPost(data) {
      await writer();
      const status = reviewStatus(data.author,data.title,data.body);
      const reference = doc(posts);
      await setDoc(reference,{...data,status,createdAt:serverTimestamp(),publishedAt:status === 'public' ? serverTimestamp() : null,
        score:0,saves:0,comments:0,lastCommentId:''});
      return {id:reference.id,status};
    },
    async comments(postId,cursor) {
      const {docs,next} = await page(thread(postId),[where('status','==','public')],
        orderBy('createdAt'),cursor,commentPageSize);
      return {items:docs.map(asRow),next};
    },
    async submitComment(postId,data) {
      await writer();
      const status = reviewStatus(data.author,data.body);
      const reference = doc(thread(postId));
      const batch = writeBatch(db);
      batch.set(reference,{...data,status,createdAt:serverTimestamp()});
      if (status === 'public') addCommentCount(batch,postId,reference.id);
      await batch.commit();
      return {id:reference.id,status};
    },
    async pending() {
      const filter = [where('status','==','pending')];
      const order = orderBy('createdAt');
      const [postPage,commentPage] = await Promise.all([
        page(posts,filter,order,null,30),
        page(collectionGroup(db,'thread'),filter,order,null,30)
      ]);
      const comments = commentPage.docs.map(entry => ({...asRow(entry),postId:entry.ref.parent.parent.id}));
      return [...postPage.docs.map(asRow),...comments].sort((a,b) => a.createdAt.toMillis() - b.createdAt.toMillis());
    },
    async moderate(item,status) {
      const reference = item.postId ? doc(thread(item.postId),item.id) : postRef(item.id);
      await runTransaction(db,async transaction => {
        const snapshot = await transaction.get(reference);
        if (snapshot.data()?.status !== 'pending') throw new Error('Материал уже обработан.');
        const patch = {status};
        if (!item.postId && status === 'public') patch.publishedAt = serverTimestamp();
        if (item.postId && status === 'public') addCommentCount(transaction,item.postId,item.id);
        transaction.update(reference,patch);
      });
    },
    async hide(id) {
      const batch = writeBatch(db);
      batch.update(postRef(id),{status:'hidden'});
      await batch.commit();
    }
  };
}
