import { BookOpen, Bookmark, CircleHelp, ClipboardPaste, Download, FilePlus, Import, Languages, Library, LogOut, Pencil, Plus, RotateCcw, Save, Search, Sparkles, X } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import type { Lexicon, LexiconEntry, TextBook, TextDoc } from '../types';
import { clampStatus, deepLUrl, desktopEntriesFromJson, googleTranslateUrl, languageName, normalizedKey, splitLines, toDesktopLexicon } from '../utils/lexicon';
import { checkTranslation, collectAutoFillCandidates, LocalTranslationError, testLocalLlm, translateSelectionWithLocalLlm, translateSentenceWithLocalLlm } from '../utils/localTranslation';
import { isWordToken, parseSentences, pickSpeechLocale, sentenceToText } from '../utils/text';

type Props = { session: Session; onSignOut: () => void };
type View = 'reader' | 'dictionary' | 'review' | 'manual';
type ReaderTokenSelection = { key: string; text: string; order: number };
type PopupAnchor = { left: number; top: number; right: number; bottom: number };
type ReaderPopup = { open: boolean; x: number; y: number; anchor: PopupAnchor | null; manual: boolean };
type TextBookmark = { sentenceIndex: number; tokenIndex: number };
type TextBookmarks = Record<string, TextBookmark>;
type TranslationProvider = 'google' | 'deepl' | 'local_llm';
type LocalConnection = 'idle' | 'checking' | 'connected' | 'offline';
type SentenceTranslation = { status: 'idle' | 'translating' | 'translated' | 'error'; text: string };
type AutoFillFailure = { word: string; reason: string };
type AutoFillState = {
  running: boolean;
  total: number;
  processed: number;
  saved: number;
  skipped: number;
  current: string;
  message: string;
  failures: AutoFillFailure[];
};
type LexiconLanguageDraft = { target_language: string; native_language: string };
type NewLexiconDraft = LexiconLanguageDraft & { title: string };
const allBooksFilter = 'all';
const unfiledBooksFilter = 'unfiled';
const statusLabel = ['Ignored', 'New', 'Seen', 'Familiar', 'Known'];
const languageOptions = [
  ['en', 'English'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['pt', 'Portuguese'],
  ['ru', 'Russian'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh', 'Chinese'],
  ['ar', 'Arabic'],
  ['he', 'Hebrew']
] as const;
const emptyNewLexicon: NewLexiconDraft = { title: '', target_language: '', native_language: 'en' };
const popupWidth = 380;
const popupHeight = 560;
const localTranslationOwnerEmail = String(import.meta.env.VITE_LOCAL_LLM_OWNER_EMAIL || import.meta.env.VITE_LIBRETRANSLATE_OWNER_EMAIL || '').trim().toLowerCase();
const initialAutoFillState: AutoFillState = {
  running: false,
  total: 0,
  processed: 0,
  saved: 0,
  skipped: 0,
  current: '',
  message: '',
  failures: []
};

export default function ReaderWorkspace({ session, onSignOut }: Props) {
  const userId = session.user.id;
  const [view, setView] = useState<View>('reader');
  const [lexicons, setLexicons] = useState<Lexicon[]>([]);
  const [isCreatingLexicon, setIsCreatingLexicon] = useState(false);
  const [newLexiconDraft, setNewLexiconDraft] = useState<NewLexiconDraft>(emptyNewLexicon);
  const [lexiconLanguageDraft, setLexiconLanguageDraft] = useState<LexiconLanguageDraft>({ target_language: '', native_language: 'en' });
  const [isSavingLexicon, setIsSavingLexicon] = useState(false);
  const [books, setBooks] = useState<TextBook[]>([]);
  const [texts, setTexts] = useState<TextDoc[]>([]);
  const [activeLexicon, setActiveLexicon] = useState<Lexicon | null>(null);
  const [activeText, setActiveText] = useState<TextDoc | null>(null);
  const [entries, setEntries] = useState<LexiconEntry[]>([]);
  const [selected, setSelected] = useState<LexiconEntry | null>(null);
  const [query, setQuery] = useState('');
  const [readerMode, setReaderMode] = useState<'full' | 'sentence'>('sentence');
  const [sentenceIndex, setSentenceIndex] = useState(0);
  const [isReading, setIsReading] = useState(false);
  const [speechRate, setSpeechRate] = useState(0.5);
  const [isAddingText, setIsAddingText] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [draftTitle, setDraftTitle] = useState('');
  const [draftBookId, setDraftBookId] = useState('');
  const [activeBookId, setActiveBookId] = useState(allBooksFilter);
  const [isEditingStory, setIsEditingStory] = useState(false);
  const [storyEditDraft, setStoryEditDraft] = useState('');
  const [isSavingStoryEdit, setIsSavingStoryEdit] = useState(false);
  const [readerTokenSelection, setReaderTokenSelection] = useState<ReaderTokenSelection[]>([]);
  const [readerPopup, setReaderPopup] = useState<ReaderPopup>({ open: false, x: 0, y: 0, anchor: null, manual: false });
  const [popupTokenPosition, setPopupTokenPosition] = useState<TextBookmark | null>(null);
  const [textBookmarks, setTextBookmarks] = useState<TextBookmarks>({});
  const [userSettings, setUserSettings] = useState<Record<string, unknown>>({});
  const [isSavingTranslationProvider, setIsSavingTranslationProvider] = useState(false);
  const [localConnection, setLocalConnection] = useState<LocalConnection>('idle');
  const [localConnectionMessage, setLocalConnectionMessage] = useState('Not tested');
  const [localApiToken, setLocalApiToken] = useState('');
  const [sentenceTranslation, setSentenceTranslation] = useState<SentenceTranslation>({ status: 'idle', text: '' });
  const [autoFillState, setAutoFillState] = useState<AutoFillState>(initialAutoFillState);
  const importRef = useRef<HTMLInputElement>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const autoFillAbortRef = useRef<AbortController | null>(null);
  const sentenceTranslationAbortRef = useRef<AbortController | null>(null);
  const entriesLoadRequestRef = useRef(0);
  const popupRef = useRef<HTMLDivElement>(null);
  const readerPanelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);

  useEffect(() => { void refreshAll(); }, []);
  useEffect(() => {
    setSelected(null);
    setReaderPopup(current => ({ ...current, open: false }));
    if (activeLexicon) void loadEntries(activeLexicon.id);
    else {
      entriesLoadRequestRef.current += 1;
      setEntries([]);
    }
  }, [activeLexicon?.id]);
  useEffect(() => {
    setLexiconLanguageDraft({
      target_language: activeLexicon?.target_language || '',
      native_language: activeLexicon?.native_language || 'en'
    });
  }, [activeLexicon?.id, activeLexicon?.target_language, activeLexicon?.native_language]);
  useEffect(() => () => {
    window.speechSynthesis.cancel();
    utteranceRef.current = null;
  }, []);
  useEffect(() => setReaderTokenSelection([]), [activeText?.id, readerMode, sentenceIndex]);
  useEffect(() => {
    sentenceTranslationAbortRef.current?.abort();
    sentenceTranslationAbortRef.current = null;
    setSentenceTranslation({ status: 'idle', text: '' });
  }, [activeText?.id, activeLexicon?.id, readerMode, sentenceIndex]);
  useEffect(() => {
    setIsEditingStory(false);
    setStoryEditDraft('');
    setIsSavingStoryEdit(false);
  }, [activeText?.id]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setReaderPopup(current => ({ ...current, open: false }));
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!readerPopup.open) return;
      const target = event.target as Node | null;
      if (target && popupRef.current?.contains(target)) return;
      if (target instanceof HTMLElement && target.closest('.reader-panel')) return;
      setReaderPopup(current => ({ ...current, open: false }));
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [readerPopup.open]);
  useEffect(() => {
    if (view !== 'reader') setReaderPopup(current => ({ ...current, open: false }));
  }, [view]);
  useEffect(() => {
    autoFillAbortRef.current?.abort();
    autoFillAbortRef.current = null;
    setAutoFillState(current => current.running
      ? { ...current, running: false, current: '', message: 'Stopped because the active text or lexicon changed.' }
      : current);
  }, [activeText?.id, activeLexicon?.id]);
  useEffect(() => () => autoFillAbortRef.current?.abort(), []);
  useEffect(() => () => sentenceTranslationAbortRef.current?.abort(), []);

  const entryMap = useMemo(() => new Map(entries.map(e => [e.normalized_key, e])), [entries]);
  const sentences = useMemo(() => parseSentences(activeText?.content || ''), [activeText?.content]);
  const visibleSentences = readerMode === 'sentence' ? sentences.slice(sentenceIndex, sentenceIndex + 1) : sentences;
  const selectedReaderPhrase = useMemo(() => readerTokenSelection
    .slice()
    .sort((a, b) => a.order - b.order)
    .map(token => token.text)
    .join(' '), [readerTokenSelection]);
  const lexiconStatusCounts = useMemo(() => {
    const counts = Array(statusLabel.length).fill(0);
    entries.forEach(entry => { counts[entry.status] += 1; });
    return counts;
  }, [entries]);
  const articleStatusCounts = useMemo(() => {
    const counts = Array(statusLabel.length).fill(0);
    let unknown = 0;
    let total = 0;
    sentences.forEach(sentence => sentence.tokens.forEach(token => {
      if (!isWordToken(token)) return;
      total += 1;
      const entry = entryMap.get(normalizedKey(token));
      if (entry) counts[entry.status] += 1;
      else unknown += 1;
    }));
    return { counts, unknown, total };
  }, [sentences, entryMap]);
  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter(e => !q || e.target.toLowerCase().includes(q) || e.native.join(' ').toLowerCase().includes(q) || e.notes.toLowerCase().includes(q));
  }, [entries, query]);
  const filteredTexts = useMemo(() => {
    if (activeBookId === allBooksFilter) return texts;
    if (activeBookId === unfiledBooksFilter) return texts.filter(text => !text.book_id);
    return texts.filter(text => text.book_id === activeBookId);
  }, [activeBookId, texts]);
  const familiar = entries.filter(e => e.status === 3);
  const due = entries.filter(e => e.status > 0 && e.status < 4);
  const isLocalTranslationOwner = Boolean(localTranslationOwnerEmail)
    && session.user.email?.trim().toLowerCase() === localTranslationOwnerEmail;
  const translationProvider: TranslationProvider = userSettings.translation_provider === 'google'
    ? 'google'
    : (userSettings.translation_provider === 'local_llm' || userSettings.translation_provider === 'libretranslate') && isLocalTranslationOwner
      ? 'local_llm'
      : 'deepl';

  async function refreshAll() {
    if (!supabase) return;
    const [{ data: lx }, { data: bookRows }, { data: tx }, { data: savedSettings }] = await Promise.all([
      supabase.from('lexicons').select('*').order('updated_at', { ascending: false }),
      supabase.from('text_books').select('*').order('title'),
      supabase.from('texts').select('*').order('updated_at', { ascending: false }),
      supabase.from('user_settings').select('settings').eq('owner_id', userId).maybeSingle()
    ]);
    const nextLexicons = (lx || []) as Lexicon[];
    const nextBooks = (bookRows || []) as TextBook[];
    const nextTexts = (tx || []) as TextDoc[];
    const settings = (savedSettings?.settings && typeof savedSettings.settings === 'object' ? savedSettings.settings : {}) as Record<string, unknown>;
    const savedLexiconId = typeof settings.active_lexicon_id === 'string' ? settings.active_lexicon_id : '';
    setLexicons(nextLexicons);
    setBooks(nextBooks);
    setTexts(nextTexts);
    setActiveLexicon(current =>
      nextLexicons.find(lexicon => lexicon.id === current?.id)
      || nextLexicons.find(lexicon => lexicon.id === savedLexiconId)
      || nextLexicons[0]
      || null
    );
    setActiveText(current => nextTexts.find(text => text.id === current?.id) || nextTexts[0] || null);
    setUserSettings(settings);
    const bookmarks = settings.text_bookmarks;
    setTextBookmarks(bookmarks && typeof bookmarks === 'object' ? bookmarks as TextBookmarks : {});
  }

  async function loadEntries(lexiconId: string) {
    if (!supabase) return;
    const requestId = ++entriesLoadRequestRef.current;
    setEntries([]);
    const pageSize = 1000;
    const allEntries: LexiconEntry[] = [];
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await supabase
        .from('lexicon_entries')
        .select('*')
        .eq('lexicon_id', lexiconId)
        .order('target')
        .range(from, from + pageSize - 1);
      if (requestId !== entriesLoadRequestRef.current) return;
      if (error) {
        alert(error.message);
        return;
      }
      const page = (data || []) as LexiconEntry[];
      allEntries.push(...page);
      if (page.length < pageSize) break;
    }
    if (requestId === entriesLoadRequestRef.current) setEntries(allEntries);
  }

  function startCreatingLexicon() {
    setNewLexiconDraft(emptyNewLexicon);
    setIsCreatingLexicon(true);
  }

  function cancelCreatingLexicon() {
    setNewLexiconDraft(emptyNewLexicon);
    setIsCreatingLexicon(false);
  }

  async function createLexicon(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    const title = newLexiconDraft.title.trim();
    if (!title || !newLexiconDraft.target_language || !newLexiconDraft.native_language) return;
    setIsSavingLexicon(true);
    const { data, error } = await supabase.from('lexicons').insert({
      owner_id: userId,
      title,
      target_language: newLexiconDraft.target_language,
      native_language: newLexiconDraft.native_language
    }).select('*').single();
    setIsSavingLexicon(false);
    if (error) return alert(error.message);
    const created = data as Lexicon;
    setLexicons(current => [created, ...current]);
    cancelCreatingLexicon();
    await selectActiveLexicon(created);
  }

  async function saveLexiconLanguages(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || !activeLexicon || !lexiconLanguageDraft.target_language || !lexiconLanguageDraft.native_language) return;
    setIsSavingLexicon(true);
    const { data, error } = await supabase
      .from('lexicons')
      .update(lexiconLanguageDraft)
      .eq('id', activeLexicon.id)
      .select('*')
      .single();
    setIsSavingLexicon(false);
    if (error) return alert(error.message);
    const saved = data as Lexicon;
    setLexicons(current => current.map(lexicon => lexicon.id === saved.id ? saved : lexicon));
    setActiveLexicon(saved);
  }

  async function createBook() {
    if (!supabase) return;
    const title = window.prompt('Book name', 'New book')?.trim();
    if (!title) return;
    const { data, error } = await supabase
      .from('text_books')
      .insert({ owner_id: userId, title })
      .select('*')
      .single();
    if (error) return alert(error.message);
    const book = data as TextBook;
    setBooks(current => [...current, book].sort((a, b) => a.title.localeCompare(b.title)));
    setActiveBookId(book.id);
    setActiveText(null);
    setDraftBookId(book.id);
    setDraftTitle('');
    setDraftText('');
    setIsAddingText(true);
  }

  function selectBook(bookId: string) {
    setActiveBookId(bookId);
    const availableTexts = bookId === allBooksFilter
      ? texts
      : bookId === unfiledBooksFilter
        ? texts.filter(text => !text.book_id)
        : texts.filter(text => text.book_id === bookId);
    setActiveText(current => availableTexts.find(text => text.id === current?.id) || availableTexts[0] || null);
    setSentenceIndex(0);
    setIsAddingText(false);
  }

  async function selectActiveLexicon(lexicon: Lexicon | null) {
    setActiveLexicon(lexicon);
    if (!supabase) return;
    const nextSettings = { ...userSettings, active_lexicon_id: lexicon?.id || null };
    const { error } = await supabase.from('user_settings').upsert({
      owner_id: userId,
      settings: nextSettings,
      updated_at: new Date().toISOString()
    }, { onConflict: 'owner_id' });
    if (error) return alert(error.message);
    setUserSettings(nextSettings);
  }

  async function saveText() {
    if (!supabase || !draftText.trim()) return;
    const payload = { owner_id: userId, book_id: draftBookId || null, title: draftTitle.trim() || 'Untitled text', content: draftText, target_language: activeLexicon?.target_language || 'auto' };
    const { data, error } = await supabase.from('texts').insert(payload).select('*').single();
    if (error) return alert(error.message);
    setTexts([data as TextDoc, ...texts]);
    setActiveText(data as TextDoc);
    setDraftText('');
    setDraftTitle('');
    setSentenceIndex(0);
    setIsAddingText(false);
  }

  async function moveActiveText(bookId: string) {
    if (!supabase || !activeText) return;
    const nextBookId = bookId || null;
    const { data, error } = await supabase
      .from('texts')
      .update({ book_id: nextBookId })
      .eq('id', activeText.id)
      .select('*')
      .single();
    if (error) return alert(error.message);
    const savedText = data as TextDoc;
    setTexts(current => current.map(text => text.id === savedText.id ? savedText : text));
    setActiveText(savedText);
    if (activeBookId !== allBooksFilter) setActiveBookId(nextBookId || unfiledBooksFilter);
  }

  function startEditingStory() {
    if (!activeText) return;
    stopSpeech();
    setReaderPopup(current => ({ ...current, open: false }));
    setStoryEditDraft(activeText.content);
    setIsEditingStory(true);
  }

  function cancelEditingStory() {
    setStoryEditDraft('');
    setIsEditingStory(false);
  }

  async function saveStoryEdit() {
    if (!supabase || !activeText || !storyEditDraft.trim() || isSavingStoryEdit) return;
    if (storyEditDraft === activeText.content) {
      cancelEditingStory();
      return;
    }

    setIsSavingStoryEdit(true);
    const { data, error } = await supabase
      .from('texts')
      .update({ content: storyEditDraft })
      .eq('id', activeText.id)
      .select('*')
      .single();

    if (error) {
      setIsSavingStoryEdit(false);
      alert(error.message);
      return;
    }

    const savedText = data as TextDoc;
    setTexts(current => current.map(text => text.id === savedText.id ? savedText : text));
    setActiveText(savedText);
    const nextSentenceCount = parseSentences(savedText.content).length;
    setSentenceIndex(current => Math.min(current, Math.max(0, nextSentenceCount - 1)));
    setStoryEditDraft('');
    setIsEditingStory(false);

    if (textBookmarks[savedText.id]) {
      const nextBookmarks = { ...textBookmarks };
      delete nextBookmarks[savedText.id];
      const nextSettings = { ...userSettings, text_bookmarks: nextBookmarks };
      const { error: bookmarkError } = await supabase.from('user_settings').upsert({
        owner_id: userId,
        settings: nextSettings,
        updated_at: new Date().toISOString()
      }, { onConflict: 'owner_id' });

      if (bookmarkError) {
        alert(`Story saved, but its bookmark could not be cleared: ${bookmarkError.message}`);
      } else {
        setTextBookmarks(nextBookmarks);
        setUserSettings(nextSettings);
      }
    }

    setIsSavingStoryEdit(false);
  }

  async function upsertEntry(target: string, patch: Partial<LexiconEntry>, forceSelect = false) {
    if (!supabase || !activeLexicon) return null;
    const key = normalizedKey(target);
    const existing = entryMap.get(key);
    const payload = {
      lexicon_id: activeLexicon.id,
      owner_id: userId,
      target,
      normalized_key: key,
      native: patch.native ?? existing?.native ?? [],
      status: clampStatus(patch.status ?? existing?.status ?? 1),
      scope: patch.scope ?? existing?.scope ?? (target.includes(' ') ? 'phrase' : 'word'),
      notes: patch.notes ?? existing?.notes ?? '',
      review: patch.review ?? existing?.review ?? {}
    };
    const query = existing
      ? supabase.from('lexicon_entries').update(payload).eq('id', existing.id).select('*').single()
      : supabase.from('lexicon_entries').insert(payload).select('*').single();
    const { data, error } = await query;
    if (error) { alert(error.message); return null; }
    const saved = data as LexiconEntry;
    setEntries(prev => existing ? prev.map(e => e.id === saved.id ? saved : e) : [...prev, saved].sort((a, b) => a.target.localeCompare(b.target)));
    setSelected(current => forceSelect || current?.normalized_key === key ? saved : current);
    return saved;
  }

  async function updateSelected(patch: Partial<LexiconEntry>) {
    if (!selected) return;
    await upsertEntry(selected.target, patch);
  }

  async function saveTextBookmark(bookmark: TextBookmark | null) {
    if (!supabase || !activeText) return;
    const nextBookmarks = { ...textBookmarks };
    if (bookmark) nextBookmarks[activeText.id] = bookmark;
    else delete nextBookmarks[activeText.id];
    const nextSettings = { ...userSettings, text_bookmarks: nextBookmarks };
    const { error } = await supabase.from('user_settings').upsert({
      owner_id: userId,
      settings: nextSettings,
      updated_at: new Date().toISOString()
    }, { onConflict: 'owner_id' });
    if (error) return alert(error.message);
    setTextBookmarks(nextBookmarks);
    setUserSettings(nextSettings);
  }

  async function saveTranslationProvider(provider: TranslationProvider) {
    if (!supabase || provider === translationProvider) return;
    const nextSettings = { ...userSettings, translation_provider: provider };
    setIsSavingTranslationProvider(true);
    const { error } = await supabase.from('user_settings').upsert({
      owner_id: userId,
      settings: nextSettings,
      updated_at: new Date().toISOString()
    }, { onConflict: 'owner_id' });
    setIsSavingTranslationProvider(false);
    if (error) return alert(error.message);
    setUserSettings(nextSettings);
  }

  function localTranslationError(error: unknown) {
    if (error instanceof LocalTranslationError) return error.message;
    return 'Could not reach LM Studio. Start its local server on port 1234, enable CORS, and allow local network access if your browser asks.';
  }

  async function checkLocalTranslation() {
    setLocalConnection('checking');
    setLocalConnectionMessage('Checking...');
    try {
      await testLocalLlm({ apiToken: localApiToken });
      setLocalConnection('connected');
      setLocalConnectionMessage('Connected · Gemma 3 4B');
      return true;
    } catch (error) {
      setLocalConnection('offline');
      setLocalConnectionMessage(localTranslationError(error));
      return false;
    }
  }

  async function saveAutoTranslation(lexiconId: string, word: string, translation: string, signal: AbortSignal) {
    if (!supabase || signal.aborted) return null;
    const key = normalizedKey(word);
    const { data: current, error: readError } = await supabase
      .from('lexicon_entries')
      .select('*')
      .eq('lexicon_id', lexiconId)
      .eq('normalized_key', key)
      .maybeSingle();
    if (readError) throw readError;
    if (signal.aborted) return null;

    const existing = current as LexiconEntry | null;
    if (existing && (existing.status !== 1 || existing.native.some(definition => definition.trim()))) return null;

    const query = existing
      ? supabase.from('lexicon_entries')
        .update({ native: [translation], status: 1 })
        .eq('id', existing.id)
        .eq('owner_id', userId)
        .select('*')
        .single()
      : supabase.from('lexicon_entries')
        .insert({
          lexicon_id: lexiconId,
          owner_id: userId,
          target: word,
          normalized_key: key,
          native: [translation],
          status: 1,
          scope: 'word',
          notes: '',
          review: {}
        })
        .select('*')
        .single();
    const { data, error } = await query;
    if (error) throw error;
    const saved = data as LexiconEntry;
    setEntries(previous => {
      const found = previous.some(entry => entry.id === saved.id);
      return found
        ? previous.map(entry => entry.id === saved.id ? saved : entry)
        : [...previous, saved].sort((a, b) => a.target.localeCompare(b.target));
    });
    setSelected(currentSelection => currentSelection?.normalized_key === key ? saved : currentSelection);
    return saved;
  }

  function stopAutoFill() {
    autoFillAbortRef.current?.abort();
  }

  async function fillNewDefinitions() {
    if (!activeLexicon || !activeText || autoFillState.running) return;
    const candidates = collectAutoFillCandidates(sentences, entryMap);
    if (candidates.length === 0) {
      setAutoFillState({ ...initialAutoFillState, message: 'No New words without definitions were found in this article.' });
      return;
    }

    const controller = new AbortController();
    autoFillAbortRef.current = controller;
    setAutoFillState({ ...initialAutoFillState, running: true, total: candidates.length });

    let model: string;
    try {
      model = await testLocalLlm({ apiToken: localApiToken, signal: controller.signal });
      setLocalConnection('connected');
      setLocalConnectionMessage('Connected · Gemma 3 4B');
    } catch (error) {
      autoFillAbortRef.current = null;
      setLocalConnection('offline');
      setLocalConnectionMessage(localTranslationError(error));
      setAutoFillState({
        ...initialAutoFillState,
        message: controller.signal.aborted ? 'Stopped.' : localTranslationError(error)
      });
      return;
    }

    let processed = 0;
    let saved = 0;
    let skipped = 0;
    const failures: AutoFillFailure[] = [];
    const source = activeLexicon.target_language || 'auto';
    const target = activeLexicon.native_language || 'en';
    const lexiconId = activeLexicon.id;

    for (const candidate of candidates) {
      if (controller.signal.aborted) break;
      setAutoFillState(current => ({ ...current, current: candidate.word }));
      try {
        const output = await translateSelectionWithLocalLlm(candidate.word, candidate.sentence, source, target, { apiToken: localApiToken, model, signal: controller.signal });
        const checked = checkTranslation(candidate.word, output);
        if (!checked.ok) {
          failures.push({ word: candidate.word, reason: checked.reason });
        } else {
          const result = await saveAutoTranslation(lexiconId, candidate.word, checked.translation, controller.signal);
          if (result) saved += 1;
          else skipped += 1;
        }
      } catch (error) {
        if (controller.signal.aborted) break;
        failures.push({
          word: candidate.word,
          reason: error instanceof Error ? error.message : 'Translation failed'
        });
      }
      processed += 1;
      setAutoFillState(current => ({
        ...current,
        processed,
        saved,
        skipped,
        failures: [...failures]
      }));
    }

    const stopped = controller.signal.aborted;
    autoFillAbortRef.current = null;
    const failed = failures.length;
    setAutoFillState({
      running: false,
      total: candidates.length,
      processed,
      saved,
      skipped,
      current: '',
      failures,
      message: stopped
        ? `Stopped after ${processed} of ${candidates.length}. Saved ${saved}.`
        : `Finished. Saved ${saved}, failed ${failed}${skipped ? `, skipped ${skipped} changed entr${skipped === 1 ? 'y' : 'ies'}` : ''}.`
    });
  }

  function goToBookmark() {
    if (!activeText) return;
    const bookmark = textBookmarks[activeText.id];
    if (!bookmark) return;
    setSentenceIndex(bookmark.sentenceIndex);
    setReaderPopup(current => ({ ...current, open: false }));
    window.requestAnimationFrame(() => {
      const token = readerPanelRef.current?.querySelector<HTMLElement>(
        `[data-reader-token-key="${bookmark.sentenceIndex}:${bookmark.tokenIndex}"]`
      );
      token?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }

  async function translateCurrentSentence() {
    if (!activeLexicon || readerMode !== 'sentence' || sentenceTranslation.status === 'translating') return;
    const sentence = sentences[sentenceIndex];
    if (!sentence) return;

    const sourceText = (sentence.raw || sentenceToText(sentence.tokens)).trim();
    if (!sourceText) return;

    const controller = new AbortController();
    sentenceTranslationAbortRef.current?.abort();
    sentenceTranslationAbortRef.current = controller;
    setSentenceTranslation({ status: 'translating', text: '' });

    try {
      const output = await translateSentenceWithLocalLlm(
        sourceText,
        activeLexicon.target_language || 'auto',
        activeLexicon.native_language || 'en',
        { apiToken: localApiToken, signal: controller.signal }
      );
      if (controller.signal.aborted) return;
      if (!output) throw new LocalTranslationError('Gemma returned an empty translation.');
      setLocalConnection('connected');
      setLocalConnectionMessage('Connected · Gemma 3 4B');
      setSentenceTranslation({ status: 'translated', text: output });
    } catch (error) {
      if (controller.signal.aborted) return;
      setLocalConnection('offline');
      setLocalConnectionMessage(localTranslationError(error));
      setSentenceTranslation({ status: 'error', text: localTranslationError(error) });
    } finally {
      if (sentenceTranslationAbortRef.current === controller) sentenceTranslationAbortRef.current = null;
    }
  }

  async function deleteSelectedEntry() {
    if (!supabase || !selected) return;
    const confirmed = window.confirm(`Delete "${selected.target}" from this lexicon? This cannot be undone.`);
    if (!confirmed) return;
    const entryId = selected.id;
    const { error } = await supabase
      .from('lexicon_entries')
      .delete()
      .eq('id', entryId)
      .eq('owner_id', userId);
    if (error) return alert(error.message);
    setEntries(prev => prev.filter(entry => entry.id !== entryId));
    setSelected(null);
    setReaderTokenSelection([]);
    setReaderPopup(current => ({ ...current, open: false }));
  }

  async function importJson(file: File) {
    if (!supabase) return;
    const raw = await file.text();
    const imported = desktopEntriesFromJson(raw);
    let targetLexicon = activeLexicon;
    if (!targetLexicon) {
      const title = file.name.replace(/\.json$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2') || 'Imported Lexicon';
      const { data, error } = await supabase.from('lexicons').insert({
        owner_id: userId,
        title,
        target_language: imported.meta?.language || imported.meta?.targetLang || 'auto',
        native_language: imported.meta?.nativeLang || imported.meta?.defLang || imported.meta?.native || 'en'
      }).select('*').single();
      if (error) return alert(error.message);
      targetLexicon = data as Lexicon;
      setLexicons(prev => [targetLexicon!, ...prev]);
      await selectActiveLexicon(targetLexicon);
    } else if (imported.meta?.language || imported.meta?.nativeLang) {
      await supabase.from('lexicons').update({ target_language: imported.meta.language || imported.meta.targetLang || targetLexicon.target_language, native_language: imported.meta.nativeLang || imported.meta.defLang || imported.meta.native || targetLexicon.native_language }).eq('id', targetLexicon.id);
    }
    const rows = imported.entries.map(e => ({
      ...e,
      lexicon_id: targetLexicon.id,
      owner_id: userId
    }));
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase.from('lexicon_entries').upsert(rows.slice(i, i + 500), { onConflict: 'lexicon_id,normalized_key' });
      if (error) return alert(error.message);
    }
    await loadEntries(targetLexicon.id);
    await refreshAll();
  }

  function exportJson() {
    if (!activeLexicon) return;
    const blob = new Blob([toDesktopLexicon(activeLexicon, entries)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeLexicon.title.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_lexicon.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function stopSpeech() {
    window.speechSynthesis.cancel();
    utteranceRef.current = null;
    setIsReading(false);
  }

  function speak(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = pickSpeechLocale(activeLexicon?.target_language);
    utterance.rate = speechRate;
    utteranceRef.current = utterance;
    setIsReading(true);
    const finish = () => {
      if (utteranceRef.current === utterance) {
        utteranceRef.current = null;
        setIsReading(false);
      }
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    window.speechSynthesis.speak(utterance);
  }

  async function openTranslation(text: string) {
    const source = activeLexicon?.target_language || 'auto';
    const target = activeLexicon?.native_language || 'en';
    if (translationProvider === 'local_llm') {
      if (!isLocalTranslationOwner) throw new Error('Local translation is not enabled for this account.');
      const sentence = readerPopup.open && popupTokenPosition ? sentences[popupTokenPosition.sentenceIndex] : null;
      try {
        const output = await translateSelectionWithLocalLlm(
          text,
          sentence ? sentence.raw || sentenceToText(sentence.tokens) : '',
          source,
          target,
          { apiToken: localApiToken }
        );
        setLocalConnection('connected');
        setLocalConnectionMessage('Connected · Gemma 3 4B');
        const checked = checkTranslation(text, output);
        if (!checked.ok) throw new LocalTranslationError(`Gemma result rejected: ${checked.reason}.`);
        return checked.translation;
      } catch (error) {
        const isResultError = error instanceof Error
          && (error.message.includes('result rejected') || error.message.includes('empty translation') || error.message.includes('incomplete translation'));
        setLocalConnection(isResultError ? 'connected' : 'offline');
        const message = isResultError && error instanceof Error ? error.message : localTranslationError(error);
        setLocalConnectionMessage(message);
        throw new Error(message);
      }
    }
    const url = translationProvider === 'deepl'
      ? deepLUrl(text, source, target)
      : googleTranslateUrl(text, source, target);
    window.open(url, `language-reader-${translationProvider}`);
  }

  function startNewText() {
    setIsAddingText(true);
    setDraftTitle('');
    setDraftText('');
    setDraftBookId(activeBookId !== allBooksFilter && activeBookId !== unfiledBooksFilter ? activeBookId : '');
    setSelected(null);
  }

  function selectedReaderText() {
    if (selectedReaderPhrase) return selectedReaderPhrase;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return '';
    const selectedRange = selection.getRangeAt(0);
    const selectedTokens = Array.from(document.querySelectorAll<HTMLElement>('.reader-text [data-reader-token="true"]'))
      .filter(token => selectedRange.intersectsNode(token))
      .map(token => token.textContent?.trim() || '')
      .filter(Boolean);
    if (selectedTokens.length > 0) return selectedTokens.join(' ');
    return selection.toString().replace(/\s+/g, ' ').trim();
  }

  const addSelectedPhrase = useCallback(async () => {
    const phrase = selectedReaderText();
    if (!phrase) {
      alert('Select a phrase in the reader first.');
      return;
    }
    const anchor = anchorFromReaderSelection();
    const position = selectedReaderPosition();
    const saved = await upsertEntry(phrase, { scope: 'phrase' }, true);
    if (!saved) return;
    setPopupTokenPosition(position);
    openReaderPopup(anchor);
    setReaderTokenSelection([]);
    window.getSelection()?.removeAllRanges();
  }, [entryMap, activeLexicon?.id, userId, selectedReaderPhrase]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (event.altKey && event.key.toLowerCase() === 't') {
        event.preventDefault();
        void addSelectedPhrase();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [addSelectedPhrase]);

  const phraseEntries = useMemo(() => entries
    .filter(e => e.scope === 'phrase')
    .map(e => ({
      status: e.status,
      parts: normalizedKey(e.target).split(' ').filter(Boolean)
    }))
    .filter(e => e.parts.length > 1)
    .sort((a, b) => b.parts.length - a.parts.length), [entries]);

  function phraseClasses(tokens: string[]) {
    const classes = Array(tokens.length).fill('');
    const words = tokens.map((token, index) => ({ token, index, key: normalizedKey(token) })).filter(item => isWordToken(item.token));

    for (let i = 0; i < words.length; i += 1) {
      if (classes[words[i].index]) continue;
      const phrase = phraseEntries.find(candidate =>
        candidate.parts.every((part, offset) => words[i + offset]?.key === part)
      );
      if (!phrase) continue;
      phrase.parts.forEach((_, offset) => {
        const word = words[i + offset];
        if (word) classes[word.index] = ` phrase phrase-status-${phrase.status}`;
      });
      i += phrase.parts.length - 1;
    }

    return classes;
  }

  function tokenClass(token: string, phraseClass = '', isManuallySelected = false) {
    const entry = entryMap.get(normalizedKey(token));
    return `${entry ? `token status-${entry.status}` : 'token status-new'}${phraseClass}${isManuallySelected ? ' token-selected' : ''}`;
  }

  function clampPopupPosition(x: number, y: number) {
    const margin = 12;
    const maxX = Math.max(margin, window.innerWidth - popupWidth - margin);
    const maxY = Math.max(margin, window.innerHeight - popupHeight - margin);
    return {
      x: Math.min(Math.max(margin, x), maxX),
      y: Math.min(Math.max(margin, y), maxY)
    };
  }

  function popupPositionForAnchor(anchor: PopupAnchor | null) {
    if (anchor) return clampPopupPosition(anchor.right + 12, anchor.top);
    const fallback = readerPanelRef.current?.getBoundingClientRect();
    if (fallback) return clampPopupPosition(fallback.right - popupWidth - 16, fallback.top + 16);
    return clampPopupPosition(window.innerWidth - popupWidth - 16, 80);
  }

  function openReaderPopup(anchor: PopupAnchor | null, forceRecenter = false) {
    setReaderPopup(current => {
      const shouldKeepPosition = current.open && !forceRecenter;
      const position = shouldKeepPosition ? { x: current.x, y: current.y } : popupPositionForAnchor(anchor);
      return { open: true, x: position.x, y: position.y, anchor: anchor || current.anchor, manual: current.manual || shouldKeepPosition };
    });
  }

  function recenterReaderPopup() {
    setReaderPopup(current => {
      const position = popupPositionForAnchor(current.anchor);
      return { ...current, open: true, x: position.x, y: position.y, manual: false };
    });
  }

  function anchorFromReaderSelection(): PopupAnchor | null {
    const firstSelected = readerTokenSelection.slice().sort((a, b) => a.order - b.order)[0];
    if (firstSelected) {
      const token = document.querySelector<HTMLElement>(`[data-reader-token-key="${firstSelected.key}"]`);
      if (token) return token.getBoundingClientRect();
    }
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      if (rect.width || rect.height) return rect;
    }
    return null;
  }

  function openToken(token: string, anchor: PopupAnchor | null = null, position: TextBookmark | null = null) {
    setReaderTokenSelection([]);
    setPopupTokenPosition(position);
    openReaderPopup(anchor);
    const entry = entryMap.get(normalizedKey(token));
    setSelected(entry || null);
    if (!entry) void upsertEntry(token, { status: 1 }, true);
  }

  function toggleReaderToken(token: string, key: string, order: number) {
    window.getSelection()?.removeAllRanges();
    setReaderTokenSelection(current => {
      if (current.some(item => item.key === key)) return current.filter(item => item.key !== key);
      return [...current, { key, text: token, order }];
    });
  }

  function hasActiveSelection() {
    return Boolean(window.getSelection()?.toString().trim());
  }

  function selectedReaderPosition(): TextBookmark | null {
    const manuallySelected = readerTokenSelection
      .slice()
      .sort((a, b) => a.order - b.order)[0];
    if (manuallySelected) {
      const [sentenceIndex, tokenIndex] = manuallySelected.key.split(':').map(Number);
      if (Number.isInteger(sentenceIndex) && Number.isInteger(tokenIndex)) return { sentenceIndex, tokenIndex };
    }

    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      const selectedToken = Array.from(document.querySelectorAll<HTMLElement>('.reader-text [data-reader-token-key]'))
        .find(token => range.intersectsNode(token));
      const [sentenceIndex, tokenIndex] = (selectedToken?.dataset.readerTokenKey || '').split(':').map(Number);
      if (Number.isInteger(sentenceIndex) && Number.isInteger(tokenIndex)) return { sentenceIndex, tokenIndex };
    }

    if (readerPopup.open && popupTokenPosition) return popupTokenPosition;
    return null;
  }

  function selectedReaderSentenceIndex() {
    return selectedReaderPosition()?.sentenceIndex ?? null;
  }

  function changeReaderMode(mode: 'full' | 'sentence') {
    if (mode === 'sentence' && readerMode === 'full') {
      const selectedIndex = selectedReaderSentenceIndex();
      if (selectedIndex !== null) {
        setSentenceIndex(Math.min(Math.max(0, selectedIndex), Math.max(0, sentences.length - 1)));
      }
    }
    setReaderMode(mode);
  }

  function needsTrailingSpace(tokens: string[], index: number) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (!next) return false;
    if (/^[,.;:!?%)\]”’]$/u.test(next)) return false;
    if (/^[(\[{“‘¿¡]$/u.test(token)) return false;
    return true;
  }

  function startPopupDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (window.matchMedia('(max-width: 700px)').matches) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, input, textarea, select')) return;
    event.preventDefault();
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - readerPopup.x,
      offsetY: event.clientY - readerPopup.y
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function movePopupDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const position = clampPopupPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
    setReaderPopup(current => ({ ...current, open: true, x: position.x, y: position.y, manual: true }));
  }

  function stopPopupDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><BookOpen size={22}/><strong>Language Reader</strong></div>
        <nav>
          <button className={view === 'reader' ? 'active' : ''} onClick={() => setView('reader')}><BookOpen size={17}/> Reader</button>
          <button className={view === 'dictionary' ? 'active' : ''} onClick={() => setView('dictionary')}><Library size={17}/> Dictionary</button>
          <button className={view === 'review' ? 'active' : ''} onClick={() => setView('review')}><Sparkles size={17}/> Review</button>
          <button className={view === 'manual' ? 'active' : ''} onClick={() => setView('manual')}><CircleHelp size={17}/> User Manual</button>
        </nav>
        <section className="side-section">
          <header><span>Lexicons</span><button onClick={startCreatingLexicon} title="New lexicon"><Plus size={16}/></button></header>
          {isCreatingLexicon && <form className="sidebar-form" onSubmit={createLexicon}>
            <label>Name<input autoFocus required placeholder="e.g. English Korean" value={newLexiconDraft.title} onChange={e => setNewLexiconDraft(current => ({ ...current, title: e.target.value }))}/></label>
            <label>Learned language<select required value={newLexiconDraft.target_language} onChange={e => setNewLexiconDraft(current => ({ ...current, target_language: e.target.value }))}>
              <option value="">Choose language...</option>
              {languageOptions.map(([code, name]) => <option key={code} value={code}>{name} ({code})</option>)}
            </select></label>
            <label>Definition language<select required value={newLexiconDraft.native_language} onChange={e => setNewLexiconDraft(current => ({ ...current, native_language: e.target.value }))}>
              {languageOptions.map(([code, name]) => <option key={code} value={code}>{name} ({code})</option>)}
            </select></label>
            <div className="button-row"><button className="primary" type="submit" disabled={isSavingLexicon}>Create</button><button type="button" onClick={cancelCreatingLexicon} disabled={isSavingLexicon}>Cancel</button></div>
          </form>}
          <select value={activeLexicon?.id || ''} onChange={e => void selectActiveLexicon(lexicons.find(l => l.id === e.target.value) || null)}>
            <option value="">No lexicon</option>
            {lexicons.map(l => <option key={l.id} value={l.id}>{l.title}</option>)}
          </select>
          <div className="sidebar-counts">
            <span><strong>{entries.length}</strong> entries</span>
            {statusLabel.map((label, status) => <span key={label}><strong>{lexiconStatusCounts[status]}</strong> {label}</span>)}
          </div>
          {activeLexicon && <details className="lexicon-settings">
            <summary>Languages · {languageName(activeLexicon.target_language)} → {languageName(activeLexicon.native_language)}</summary>
            <form className="sidebar-form" onSubmit={saveLexiconLanguages}>
              <label>Learned language<select required value={lexiconLanguageDraft.target_language} onChange={e => setLexiconLanguageDraft(current => ({ ...current, target_language: e.target.value }))}>
                {activeLexicon.target_language === 'auto' && <option value="auto">Auto-detect (not recommended)</option>}
                {languageOptions.map(([code, name]) => <option key={code} value={code}>{name} ({code})</option>)}
              </select></label>
              <label>Definition language<select required value={lexiconLanguageDraft.native_language} onChange={e => setLexiconLanguageDraft(current => ({ ...current, native_language: e.target.value }))}>
                {languageOptions.map(([code, name]) => <option key={code} value={code}>{name} ({code})</option>)}
              </select></label>
              <button className="primary" type="submit" disabled={isSavingLexicon}>Save languages</button>
            </form>
          </details>}
          <div className="button-row">
            <button onClick={() => importRef.current?.click()}><Import size={15}/> Import</button>
            <button onClick={exportJson} disabled={!activeLexicon}><Download size={15}/> Export</button>
          </div>
          <input ref={importRef} type="file" accept=".json,application/json" hidden onChange={e => e.target.files?.[0] && void importJson(e.target.files[0])}/>
        </section>
        <section className="side-section">
          <header><span>Books</span><button disabled={isEditingStory || isSavingStoryEdit} onClick={() => void createBook()} title="New book"><Plus size={16}/></button></header>
          <select disabled={isEditingStory || isSavingStoryEdit} value={activeBookId} onChange={e => selectBook(e.target.value)}>
            <option value={allBooksFilter}>All books</option>
            {books.map(book => <option key={book.id} value={book.id}>{book.title}</option>)}
            <option value={unfiledBooksFilter}>Unfiled</option>
          </select>
        </section>
        <section className="side-section">
          <header><span>Texts</span><button disabled={isEditingStory || isSavingStoryEdit} onClick={startNewText} title="New story"><Plus size={16}/></button></header>
          <select disabled={isEditingStory || isSavingStoryEdit} value={activeText?.id || ''} onChange={e => { setActiveText(texts.find(t => t.id === e.target.value) || null); setSentenceIndex(0); }}>
            <option value="">No text</option>
            {filteredTexts.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        </section>
        {isLocalTranslationOwner && <section className="side-section local-translation">
          <header><span>Gemma 3 4B · Local translation</span><Sparkles size={15}/></header>
          <input type="password" aria-label="LM Studio API token" placeholder="API token (if required)" autoComplete="off" value={localApiToken} disabled={localConnection === 'checking' || autoFillState.running} onChange={event => { setLocalApiToken(event.target.value); setLocalConnection('idle'); setLocalConnectionMessage('Not tested'); }}/>
          <p className={`local-status ${localConnection}`}>{localConnectionMessage}</p>
          <button
            onClick={() => void checkLocalTranslation()}
            disabled={localConnection === 'checking' || autoFillState.running}
          >{localConnection === 'checking' ? 'Checking...' : 'Test connection'}</button>
          <button
            className="primary"
            onClick={() => void fillNewDefinitions()}
            disabled={!activeText || !activeLexicon || autoFillState.running}
          >Fill new definitions</button>
          {autoFillState.running && <>
            <progress max={autoFillState.total || 1} value={autoFillState.processed}/>
            <p className="local-progress">{autoFillState.processed} / {autoFillState.total}{autoFillState.current ? ` · ${autoFillState.current}` : ''}</p>
            <button className="danger" onClick={stopAutoFill}>Stop</button>
          </>}
          {!autoFillState.running && autoFillState.message && <p className="local-result">{autoFillState.message}</p>}
          {!autoFillState.running && autoFillState.failures.length > 0 && <details>
            <summary>{autoFillState.failures.length} failed word{autoFillState.failures.length === 1 ? '' : 's'}</summary>
            <ul>{autoFillState.failures.map(failure => <li key={failure.word}><strong>{failure.word}</strong>: {failure.reason}</li>)}</ul>
          </details>}
        </section>}
        <button className="ghost signout" onClick={onSignOut}><LogOut size={16}/> Sign out</button>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <div><p className="eyebrow">Invite-only web beta</p><h1>{view === 'reader' ? activeText?.title || 'Reader' : view === 'dictionary' ? 'Dictionary' : view === 'review' ? 'Review' : 'User Manual'}</h1></div>
        </header>

        {view === 'reader' && <section className="reader-grid">
          <div ref={readerPanelRef} className="panel reader-panel">
            {(!activeText || isAddingText) && <div className="new-text">
              <input placeholder="Text title" value={draftTitle} onChange={e => setDraftTitle(e.target.value)} />
              <label>Book<select value={draftBookId} onChange={e => setDraftBookId(e.target.value)}>
                <option value="">Unfiled</option>
                {books.map(book => <option key={book.id} value={book.id}>{book.title}</option>)}
              </select></label>
              <textarea placeholder="Paste a reading text here..." value={draftText} onChange={e => setDraftText(e.target.value)} />
              <div className="button-row">
                <button className="primary" onClick={saveText}><FilePlus size={16}/> Save story</button>
                {activeText && <button onClick={() => setIsAddingText(false)}>Cancel</button>}
              </div>
            </div>}
            {activeText && !isAddingText && isEditingStory && <div className="story-editor">
              <textarea
                aria-label="Story text"
                value={storyEditDraft}
                onChange={event => setStoryEditDraft(event.target.value)}
                autoFocus
              />
              <div className="button-row">
                <button className="primary" disabled={!storyEditDraft.trim() || isSavingStoryEdit} onClick={() => void saveStoryEdit()}><Save size={16}/> {isSavingStoryEdit ? 'Saving...' : 'Save changes'}</button>
                <button disabled={isSavingStoryEdit} onClick={cancelEditingStory}>Cancel</button>
              </div>
            </div>}
            {activeText && !isAddingText && !isEditingStory && <>
              <div className="reader-toolbar">
                <div className="segmented small"><button className={readerMode === 'sentence' ? 'active' : ''} onClick={() => changeReaderMode('sentence')}>Sentence</button><button className={readerMode === 'full' ? 'active' : ''} onClick={() => changeReaderMode('full')}>Full text</button></div>
                {readerMode === 'sentence' && <div className="pager"><button onClick={() => setSentenceIndex(Math.max(0, sentenceIndex - 1))}>Previous</button><span>{Math.min(sentenceIndex + 1, sentences.length)} / {sentences.length}</span><button onClick={() => setSentenceIndex(Math.min(sentences.length - 1, sentenceIndex + 1))}>Next</button></div>}
                <div className="button-row reader-actions">
                  <button disabled={!activeLexicon} onClick={() => void addSelectedPhrase()}><Search size={16}/> Look up</button>
                  <button disabled={!activeLexicon} onClick={() => void addSelectedPhrase()}>Add phrase</button>
                  {selectedReaderPhrase && <button className="ghost" onClick={() => setReaderTokenSelection([])}>Clear</button>}
                  <button disabled={!activeText || !textBookmarks[activeText.id]} onClick={goToBookmark}><Bookmark size={16}/> Go to bookmark</button>
                  <button onClick={startEditingStory}><Pencil size={16}/> Edit story</button>
                </div>
                <label className="book-control">Book <select value={activeText.book_id || ''} onChange={e => void moveActiveText(e.target.value)}>
                  <option value="">Unfiled</option>
                  {books.map(book => <option key={book.id} value={book.id}>{book.title}</option>)}
                </select></label>
                <label className="rate-control">Speed <input type="range" min="0.25" max="1" step="0.05" value={speechRate} onChange={event => setSpeechRate(Number(event.target.value))}/><span>{speechRate.toFixed(2)}x</span></label>
                <button className={isReading ? 'danger' : ''} onClick={() => isReading ? stopSpeech() : speak(sentenceToText(visibleSentences.flatMap(s => s.tokens)))}>{isReading ? 'Stop' : 'Read'}</button>
                {readerMode === 'sentence' && isLocalTranslationOwner && <button
                  disabled={!activeLexicon || !sentences[sentenceIndex] || sentenceTranslation.status === 'translating'}
                  onClick={() => void translateCurrentSentence()}
                ><Languages size={16}/> {sentenceTranslation.status === 'translating' ? 'Translating...' : sentenceTranslation.status === 'translated' ? 'Translate again' : 'Translate sentence'}</button>}
                {selectedReaderPhrase && <div className="phrase-preview">{selectedReaderPhrase}</div>}
                {readerMode === 'sentence' && sentenceTranslation.status !== 'idle' && sentenceTranslation.status !== 'translating' && <div
                  className={`sentence-translation ${sentenceTranslation.status === 'error' ? 'error' : ''}`}
                  role={sentenceTranslation.status === 'error' ? 'alert' : 'status'}
                >
                  <span>{sentenceTranslation.status === 'error' ? 'Translation failed' : `${activeLexicon?.native_language || 'en'} translation`}</span>
                  <p>{sentenceTranslation.text}</p>
                </div>}
              </div>
              <section className="reader-summary">
                <p>Ctrl-click multiple words, then click Look up to create or open a phrase.</p>
                <div className="reader-counts">
                  <span><strong>{articleStatusCounts.total}</strong> words</span>
                  <span><strong>{articleStatusCounts.unknown}</strong> Unknown</span>
                  {statusLabel.map((label, status) => <span key={label}><strong>{articleStatusCounts.counts[status]}</strong> {label}</span>)}
                </div>
              </section>
              <article className="reader-text">
                {visibleSentences.map((s, si) => {
                  const sentenceOrder = readerMode === 'sentence' ? sentenceIndex + si : si;
                  const phraseTokenClasses = phraseClasses(s.tokens);
                  return <p key={`${s.raw}-${si}`}>{s.tokens.map((token, ti) => {
                    const trailingSpace = needsTrailingSpace(s.tokens, ti) ? ' ' : '';
                    return isWordToken(token)
                    ? (() => {
                      const readerTokenKey = `${sentenceOrder}:${ti}`;
                      const isManuallySelected = readerTokenSelection.some(item => item.key === readerTokenKey);
                      return <Fragment key={`${token}-${ti}`}>
                        <span
                        key={`${token}-${ti}`}
                        role="button"
                        tabIndex={0}
                        data-reader-token="true"
                        data-reader-token-key={readerTokenKey}
                        className={`${tokenClass(token, phraseTokenClasses[ti], isManuallySelected)}${activeText && textBookmarks[activeText.id]?.sentenceIndex === sentenceOrder && textBookmarks[activeText.id]?.tokenIndex === ti ? ' token-bookmarked' : ''}`}
                        onClick={event => {
                          if (event.ctrlKey || event.metaKey) {
                            event.preventDefault();
                            toggleReaderToken(token, readerTokenKey, sentenceOrder * 10000 + ti);
                            return;
                          }
                          if (!hasActiveSelection()) openToken(token, event.currentTarget.getBoundingClientRect(), { sentenceIndex: sentenceOrder, tokenIndex: ti });
                        }}
                        onKeyDown={event => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            openToken(token, event.currentTarget.getBoundingClientRect(), { sentenceIndex: sentenceOrder, tokenIndex: ti });
                          }
                        }}
                        >{token}</span>
                        {trailingSpace}
                      </Fragment>;
                    })()
                    : <Fragment key={`${token}-${ti}`}><span className="punct">{token}</span>{trailingSpace}</Fragment>;
                  })}</p>;
                })}
              </article>
            </>}
          </div>
          {selected && readerPopup.open && <div
            ref={popupRef}
            className="reader-popup panel"
            style={{ left: readerPopup.x, top: readerPopup.y }}
          >
            <div
              className="reader-popup-titlebar"
              onPointerDown={startPopupDrag}
              onPointerMove={movePopupDrag}
              onPointerUp={stopPopupDrag}
              onPointerCancel={stopPopupDrag}
            >
              <span>Lexicon entry</span>
              <div className="button-row">
                <button
                  className={activeText && popupTokenPosition && textBookmarks[activeText.id]?.sentenceIndex === popupTokenPosition.sentenceIndex && textBookmarks[activeText.id]?.tokenIndex === popupTokenPosition.tokenIndex ? 'bookmark-active' : 'ghost'}
                  disabled={!activeText || !popupTokenPosition}
                  onClick={() => {
                    if (!activeText || !popupTokenPosition) return;
                    const current = textBookmarks[activeText.id];
                    const isCurrent = current?.sentenceIndex === popupTokenPosition.sentenceIndex && current?.tokenIndex === popupTokenPosition.tokenIndex;
                    void saveTextBookmark(isCurrent ? null : popupTokenPosition);
                  }}
                  title="Bookmark this spot"
                  aria-label="Bookmark this spot"
                ><Bookmark size={15}/></button>
                <button className="ghost" onClick={recenterReaderPopup} title="Recenter"><RotateCcw size={15}/></button>
                <button className="ghost" onClick={() => setReaderPopup(current => ({ ...current, open: false }))} title="Close"><X size={15}/></button>
              </div>
            </div>
            <div className="entry-editor reader-popup-editor">
              <EntryEditorFields selected={selected} onChange={updateSelected} onTranslate={openTranslation} translationProvider={translationProvider} onTranslationProviderChange={saveTranslationProvider} isSavingTranslationProvider={isSavingTranslationProvider} allowLocalTranslation={isLocalTranslationOwner} onDelete={deleteSelectedEntry} />
            </div>
          </div>}
        </section>}

        {view === 'dictionary' && <section className="panel dictionary-panel">
          <label className="search"><Search size={16}/><input placeholder="Search target, definition, or notes" value={query} onChange={e => setQuery(e.target.value)} /></label>
          <div className="entry-list">{filteredEntries.map(e => <button key={e.id} onClick={() => setSelected(e)} className={selected?.id === e.id ? 'active' : ''}><strong>{e.target}</strong><span>{e.native.join(' • ') || 'No definition'}</span><em>{statusLabel[e.status]}</em></button>)}</div>
          <EntryEditor selected={selected} onChange={updateSelected} onTranslate={openTranslation} translationProvider={translationProvider} onTranslationProviderChange={saveTranslationProvider} isSavingTranslationProvider={isSavingTranslationProvider} allowLocalTranslation={isLocalTranslationOwner} onDelete={deleteSelectedEntry} />
        </section>}

        {view === 'review' && <section className="review-grid">
          <ReviewColumn title="Familiar flashcards" entries={familiar} actionLabel="Mark seen" onAction={e => upsertEntry(e.target, { status: 2 })}/>
          <ReviewColumn title="SRS practice" entries={due} actionLabel="Mark known" onAction={e => upsertEntry(e.target, { status: 4 })}/>
        </section>}

        {view === 'manual' && <UserManual/>}
      </main>
    </div>
  );
}

type EntryEditorProps = {
  selected: LexiconEntry | null;
  onChange: (patch: Partial<LexiconEntry>) => void;
  onTranslate: (text: string) => Promise<string | void>;
  translationProvider: TranslationProvider;
  onTranslationProviderChange: (provider: TranslationProvider) => void;
  isSavingTranslationProvider: boolean;
  allowLocalTranslation: boolean;
  onDelete: () => void;
};

function EntryEditor({ selected, onChange, onTranslate, translationProvider, onTranslationProviderChange, isSavingTranslationProvider, allowLocalTranslation, onDelete }: EntryEditorProps) {
  if (!selected) return <aside className="panel entry-editor empty"><p>Select a word to edit its lexicon entry.</p></aside>;
  return <aside className="panel entry-editor">
    <EntryEditorFields selected={selected} onChange={onChange} onTranslate={onTranslate} translationProvider={translationProvider} onTranslationProviderChange={onTranslationProviderChange} isSavingTranslationProvider={isSavingTranslationProvider} allowLocalTranslation={allowLocalTranslation} onDelete={onDelete} />
  </aside>;
}

function EntryEditorFields({ selected, onChange, onTranslate, translationProvider, onTranslationProviderChange, isSavingTranslationProvider, allowLocalTranslation, onDelete }: Omit<EntryEditorProps, 'selected'> & { selected: LexiconEntry }) {
  const [nativeText, setNativeText] = useState('');
  const [notes, setNotes] = useState('');
  const [needsSeenPrompt, setNeedsSeenPrompt] = useState(false);
  const [isTranslating, setIsTranslating] = useState(false);
  const [translationError, setTranslationError] = useState('');
  const definitionRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setNativeText((selected.native || []).join('\n')); setNotes(selected.notes || ''); }, [selected.id, selected.native, selected.notes]);
  useEffect(() => setNeedsSeenPrompt(false), [selected.id]);
  const saveWithDrafts = (patch: Partial<LexiconEntry> = {}, promptToMarkSeen = false) => {
    const nextNative = patch.native ?? splitLines(nativeText);
    const definitionChanged = nextNative.join('\n') !== (selected.native || []).join('\n');
    const remainsNew = (patch.status ?? selected.status) === 1;
    const shouldOfferSeen = (needsSeenPrompt || definitionChanged) && nextNative.length > 0 && remainsNew;
    const shouldMarkSeen = promptToMarkSeen && shouldOfferSeen
      && window.confirm(`A definition was added to "${selected.target}". Move it to Seen?`);
    if (!remainsNew || promptToMarkSeen) setNeedsSeenPrompt(false);
    onChange({ native: nextNative, notes, ...patch, ...(shouldMarkSeen ? { status: 2 } : {}) });
  };
  useEffect(() => {
    const onStatusShortcut = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || !/^[0-4]$/.test(event.key)) return;
      const target = event.target;
      if (target instanceof HTMLElement && (
        target.matches('input, textarea, select')
        || target.isContentEditable
      )) return;
      event.preventDefault();
      saveWithDrafts({ status: clampStatus(event.key) });
    };
    window.addEventListener('keydown', onStatusShortcut);
    return () => window.removeEventListener('keydown', onStatusShortcut);
  }, [selected.id, selected.native, selected.status, nativeText, notes, needsSeenPrompt, onChange]);
  const isLeavingEntry = (event: { currentTarget: HTMLElement; relatedTarget: EventTarget | null }) => {
    const editor = event.currentTarget.closest('.entry-editor');
    return !(event.relatedTarget instanceof Node && editor?.contains(event.relatedTarget));
  };
  async function pasteDefinition() {
    try {
      const pasted = await navigator.clipboard.readText();
      if (!pasted) return;
      const textarea = definitionRef.current;
      const start = textarea?.selectionStart ?? nativeText.length;
      const end = textarea?.selectionEnd ?? nativeText.length;
      const nextText = `${nativeText.slice(0, start)}${pasted}${nativeText.slice(end)}`;
      setNativeText(nextText);
      setNeedsSeenPrompt(selected.status === 1 && splitLines(nextText).join('\n') !== (selected.native || []).join('\n'));
      requestAnimationFrame(() => {
        textarea?.focus();
        textarea?.setSelectionRange(start + pasted.length, start + pasted.length);
      });
    } catch {
      alert('Clipboard access was blocked. Allow clipboard access for this site, then try Paste again.');
    }
  }
  async function translateEntry() {
    setTranslationError('');
    setIsTranslating(true);
    try {
      const translation = await onTranslate(selected.target);
      if (!translation) return;
      const definitions = splitLines(nativeText);
      if (!definitions.some(definition => definition.toLocaleLowerCase() === translation.toLocaleLowerCase())) {
        const nextText = [...definitions, translation].join('\n');
        setNativeText(nextText);
        setNeedsSeenPrompt(selected.status === 1);
      }
    } catch (error) {
      setTranslationError(error instanceof Error ? error.message : 'Translation failed.');
    } finally {
      setIsTranslating(false);
    }
  }
  return <>
    <header>
      <h2>{selected.target}</h2>
      <div className="translator-controls">
        <select
          aria-label="Translation service"
          value={translationProvider}
          disabled={isSavingTranslationProvider}
          onChange={e => void onTranslationProviderChange(e.target.value as TranslationProvider)}
        >
          <option value="google">Google Translate</option>
          <option value="deepl">DeepL</option>
          {allowLocalTranslation && <option value="local_llm">Local Gemma 3 4B</option>}
        </select>
        <button disabled={isTranslating || isSavingTranslationProvider} onClick={() => void translateEntry()}>{isTranslating ? 'Translating...' : 'Translate'}</button>
      </div>
    </header>
    {translationError && <p className="translation-error" role="alert">{translationError}</p>}
    <label>Status<select value={selected.status} onChange={e => saveWithDrafts({ status: clampStatus(e.target.value) })}>{statusLabel.map((label, i) => <option key={label} value={i}>{i} - {label}</option>)}</select></label>
    <div className="status-actions">{statusLabel.map((label, status) => <button key={label} className={selected.status === status ? 'active' : ''} onClick={() => saveWithDrafts({ status: clampStatus(status) })}>{label}</button>)}</div>
    <small>Keyboard shortcut: press 0–4 to change this entry’s status.</small>
    <label>Definitions<span className="field-label-actions"><button type="button" onClick={() => void pasteDefinition()}><ClipboardPaste size={14}/> Paste</button></span><textarea ref={definitionRef} value={nativeText} onChange={e => { setNativeText(e.target.value); setNeedsSeenPrompt(selected.status === 1 && splitLines(e.target.value).join('\n') !== (selected.native || []).join('\n')); }} onBlur={e => { if (isLeavingEntry(e)) saveWithDrafts({}, true); }}/></label>
    <label>Notes<textarea value={notes} onChange={e => setNotes(e.target.value)} onBlur={e => { if (isLeavingEntry(e)) saveWithDrafts({}, true); }}/></label>
    <div className="entry-editor-actions">
      <button className="primary" onClick={() => saveWithDrafts({}, true)}><Save size={16}/> Save</button>
      <button className="danger" onClick={onDelete}>Delete</button>
    </div>
  </>;
}

function UserManual() {
  return <article className="panel user-manual">
    <header className="manual-intro">
      <p className="eyebrow">Language Reader Web</p>
      <h2>How to use the app</h2>
      <p>Language Reader helps you read in another language, build a personal lexicon as you go, and review what you learn. Your texts, lexicons, settings, and reading bookmarks follow your signed-in account.</p>
    </header>

    <nav className="manual-contents" aria-label="Manual contents">
      <a href="#manual-start">Getting started</a>
      <a href="#manual-reader">Reader</a>
      <a href="#manual-words">Words and phrases</a>
      <a href="#manual-dictionary">Dictionary</a>
      <a href="#manual-review">Review</a>
      <a href="#manual-transfer">Import and export</a>
      <a href="#manual-special">Special-request features</a>
    </nav>

    <section id="manual-start">
      <h3>Getting started</h3>
      <ol>
        <li><strong>Choose or create a lexicon.</strong> Use the Lexicons menu on the left. Choose the language you are learning and the language used for definitions. You can correct either setting later under Languages.</li>
        <li><strong>Choose or create a book.</strong> Books group related texts, such as the chapters of John or a collection of news articles. Existing texts appear under Unfiled until you assign them.</li>
        <li><strong>Choose or add a text.</strong> Use the Texts menu, or its plus button, to paste a story or article, give it a title, and choose its book.</li>
        <li><strong>Start reading.</strong> Words are color-coded by learning status. Click any word to open its entry without leaving the text.</li>
      </ol>
    </section>

    <section id="manual-reader">
      <h3>Reading texts</h3>
      <dl>
        <div><dt>Books</dt><dd>Choose a book in the sidebar to see only its texts. Use the Book menu in the reader toolbar to move the current text to another book or back to Unfiled.</dd></div>
        <div><dt>Sentence mode</dt><dd>Shows one sentence at a time. Use Previous and Next to move through the text.</dd></div>
        <div><dt>Full text mode</dt><dd>Shows the entire text on one scrollable page.</dd></div>
        <div><dt>Read aloud</dt><dd>Click Read to hear the visible sentence or full text using your browser's speech voice. Use the Speed control to slow down or speed up playback.</dd></div>
        <div><dt>Edit story</dt><dd>Correct or replace the current text. Saving an edit clears its old bookmark because word positions may have changed.</dd></div>
        <div><dt>Reading counts</dt><dd>The summary bar shows total words and counts for Unknown, Ignored, New, Seen, Familiar, and Known words.</dd></div>
      </dl>
    </section>

    <section id="manual-words">
      <h3>Words, phrases, and bookmarks</h3>
      <p>Click a word to open the movable entry panel. Add definitions and notes, translate it with Google Translate or DeepL, change its learning status, or delete the entry. Definitions can be pasted directly from your clipboard. Press <kbd>0</kbd> through <kbd>4</kbd> while editing an entry to change its status quickly.</p>
      <div className="manual-statuses" aria-label="Learning statuses">
        <span className="status-0"><strong>0 Ignored</strong> — excluded from study</span>
        <span className="status-1"><strong>1 New</strong> — newly encountered</span>
        <span className="status-2"><strong>2 Seen</strong> — reviewed once</span>
        <span className="status-3"><strong>3 Familiar</strong> — becoming comfortable</span>
        <span className="status-4"><strong>4 Known</strong> — learned</span>
      </div>
      <h4>Phrases</h4>
      <p>Hold Ctrl (or Command on a Mac) and click several words, then choose Look up or Add phrase. Saved phrases appear with a dotted underline colored by their status. Use Clear to end a multi-word selection.</p>
      <h4>Bookmarks</h4>
      <p>Open a word and click the bookmark icon in the entry panel to save that exact reading position. Choose Go to bookmark later to return to it. Each text keeps its own bookmark.</p>
    </section>

    <section id="manual-dictionary">
      <h3>Dictionary</h3>
      <p>The Dictionary lists every entry in the active lexicon. Search across target words, definitions, and notes; select an entry to edit its definitions, notes, status, translation service, or delete it. Changes made here also update the word colors in the Reader.</p>
    </section>

    <section id="manual-review">
      <h3>Review</h3>
      <p>The Review page offers two lightweight study queues. Familiar flashcards let you cycle through Familiar entries and mark them Seen. SRS practice includes study-active entries and lets you mark them Known. Use Next to skip to another card.</p>
    </section>

    <section id="manual-transfer">
      <h3>Import and export</h3>
      <p>Use Import to bring in a compatible lexicon JSON file, including its language settings, definitions, statuses, word-or-phrase scope, notes, and review metadata. Export downloads the active lexicon in the desktop-compatible JSON format for backup or transfer.</p>
    </section>

    <section id="manual-special" className="manual-special">
      <div className="special-request-label">Special request only</div>
      <h3>Local Gemma 3 4B features</h3>
      <p>These tools are enabled only for specifically approved accounts. Load Gemma 3 4B in LM Studio, start its local server at <code>http://127.0.0.1:1234</code>, and enable CORS. Keep network sharing off and use API authentication; enter the token in the local translation panel for this session. Text is sent directly from the browser to that local service, not through the hosted app.</p>
      <ul>
        <li><strong>Translate a word or phrase:</strong> Choose Local Gemma 3 4B in an entry popup. The full sentence supplies context, but only the selected word or phrase's translation is added to the Definitions field.</li>
        <li><strong>Translate sentence:</strong> In Sentence mode, translate the entire visible sentence into the active lexicon's native language and show the result inline.</li>
        <li><strong>Fill new definitions:</strong> Test the local connection, find New words in the active text that lack definitions, translate them using their first sentence as context, and save acceptable results automatically. Progress can be stopped, and failed words are reported for review.</li>
      </ul>
      <p>Access to these features is available by special request only.</p>
    </section>
  </article>;
}

function ReviewColumn({ title, entries, actionLabel, onAction }: { title: string; entries: LexiconEntry[]; actionLabel: string; onAction: (entry: LexiconEntry) => void }) {
  const [index, setIndex] = useState(0);
  const entry = entries[index % Math.max(entries.length, 1)];
  return <section className="panel review-card"><h2>{title}</h2>{entry ? <><div className="flash-term">{entry.target}</div><div className="flash-defs">{entry.native.join(' • ') || 'No definition yet'}</div><div className="button-row"><button onClick={() => setIndex(index + 1)}>Next</button><button className="primary" onClick={() => onAction(entry)}>{actionLabel}</button></div></> : <p>No entries here yet.</p>}</section>;
}
