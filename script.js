/**
 * Perplexity AI — Application Logic
 *
 * Features:
 *  - Multi-turn chat with Gemini 2.5 Flash (SSE streaming)
 *  - Persistent chat history in LocalStorage
 *  - Web Speech API voice input with pulse animation
 *  - Toast notifications with auto-retry on 503
 *  - Sidebar toggle, new chat, delete, clear all
 */

document.addEventListener('DOMContentLoaded', () => App.init());

const App = (() => {

    // =====================================================================
    // STATE
    // =====================================================================
    const STORAGE_KEY = 'perplexity_chat_history';

    let sessions = [];          // [{ id, title, messages: [{role,content}], ts }]
    let activeSessionId = null;
    let isStreaming = false;
    let abortCtrl = null;
    let uploadedFileId = null;

    // Voice recognition
    let recognition = null;
    let isRecording = false;

    // =====================================================================
    // DOM CACHE
    // =====================================================================
    const $ = (s) => document.querySelector(s);
    const el = {};

    function cacheDom() {
        el.sidebar       = $('#sidebar');
        el.sidebarOverlay = $('#sidebar-overlay');
        el.sidebarToggle = $('#sidebar-toggle');
        el.topbarMenu    = $('#topbar-menu');
        el.topbarTitle   = $('#topbar-title');
        el.historyList   = $('#history-list');
        el.btnNewChat    = $('#btn-new-chat');
        el.btnClearAll   = $('#btn-clear-all');

        el.homeView      = $('#home-view');
        el.chatView      = $('#chat-view');
        el.chatMessages  = $('#chat-messages');

        el.searchForm    = $('#search-form');
        el.searchInput   = $('#search-input');
        el.chatForm      = $('#chat-form');
        el.chatInput     = $('#chat-input');

        el.homeVoiceBtn  = $('#home-voice-btn');
        el.chatVoiceBtn  = $('#chat-voice-btn');

        el.toastContainer = $('#toast-container');

        el.confirmModal  = $('#confirm-modal');
        el.modalCancel   = $('#modal-cancel');
        el.modalConfirm  = $('#modal-confirm');

        el.globalFileUpload = $('#global-file-upload');
        el.homeAttachBtn = $('#home-attach-btn');
        el.chatAttachBtn = $('#chat-attach-btn');
        el.fileBadgeHome = $('#file-badge-home');
        el.fileBadgeChat = $('#file-badge-chat');
        el.removeFileHome = el.fileBadgeHome.querySelector('.file-badge__remove');
        el.removeFileChat = el.fileBadgeChat.querySelector('.file-badge__remove');
        el.fileNameHome = el.fileBadgeHome.querySelector('.file-badge__name');
        el.fileNameChat = el.fileBadgeChat.querySelector('.file-badge__name');
    }

    // =====================================================================
    // INITIALIZATION
    // =====================================================================
    function init() {
        cacheDom();
        loadSessions();
        renderHistoryList();
        bindEvents();
        setupVoice();
        autoGrowTextarea(el.searchInput);
        autoGrowTextarea(el.chatInput);
    }

    // =====================================================================
    // EVENTS
    // =====================================================================
    function bindEvents() {
        // Sidebar toggle
        el.sidebarToggle.addEventListener('click', toggleSidebar);
        el.topbarMenu.addEventListener('click', toggleSidebar);
        el.sidebarOverlay.addEventListener('click', closeSidebar);

        // New chat
        el.btnNewChat.addEventListener('click', newChat);

        // Clear all
        el.btnClearAll.addEventListener('click', () => showModal());
        el.modalCancel.addEventListener('click', hideModal);
        el.modalConfirm.addEventListener('click', () => { clearAllHistory(); hideModal(); });

        // Search form
        el.searchForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const t = el.searchInput.value.trim();
            if (!t || isStreaming) return;
            startConversation(t);
        });

        // Chat form
        el.chatForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const t = el.chatInput.value.trim();
            if (!t || isStreaming) return;
            sendFollowUp(t);
        });

        // Enter to submit
        [el.searchInput, el.chatInput].forEach(ta => {
            ta.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    ta.closest('form').dispatchEvent(new Event('submit'));
                }
            });
        });

        // Suggestion chips
        document.querySelectorAll('.suggestion-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                const text = chip.textContent.trim();
                el.searchInput.value = text;
                startConversation(text);
            });
        });

        // Voice buttons
        el.homeVoiceBtn.addEventListener('click', () => toggleVoice(el.searchInput, el.homeVoiceBtn));
        el.chatVoiceBtn.addEventListener('click', () => toggleVoice(el.chatInput, el.chatVoiceBtn));

        // File Attach
        el.homeAttachBtn.addEventListener('click', () => el.globalFileUpload.click());
        el.chatAttachBtn.addEventListener('click', () => el.globalFileUpload.click());
        el.globalFileUpload.addEventListener('change', handleFileUpload);
        el.removeFileHome.addEventListener('click', removeFile);
        el.removeFileChat.addEventListener('click', removeFile);
    }

    // =====================================================================
    // SIDEBAR TOGGLE
    // =====================================================================
    function toggleSidebar() {
        el.sidebar.classList.toggle('collapsed');
        if (!el.sidebar.classList.contains('collapsed')) {
            el.sidebarOverlay.classList.add('visible');
        } else {
            el.sidebarOverlay.classList.remove('visible');
        }
    }

    function closeSidebar() {
        el.sidebar.classList.add('collapsed');
        el.sidebarOverlay.classList.remove('visible');
    }

    // =====================================================================
    // VIEWS
    // =====================================================================
    function showHome() {
        el.homeView.style.display = 'flex';
        el.chatView.style.display = 'none';
        el.topbarTitle.textContent = 'New Chat';
        el.searchInput.value = '';
        el.searchInput.focus();
    }

    function showChat() {
        el.homeView.style.display = 'none';
        el.chatView.style.display = 'flex';
        el.chatInput.focus();
    }

    // =====================================================================
    // HISTORY — LocalStorage CRUD
    // =====================================================================
    function loadSessions() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            sessions = raw ? JSON.parse(raw) : [];
        } catch (_) { sessions = []; }
    }

    function saveSessions() {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
    }

    function createSession(firstMessage) {
        const session = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            title: firstMessage.slice(0, 60),
            messages: [],
            ts: Date.now(),
        };
        sessions.unshift(session);
        activeSessionId = session.id;
        saveSessions();
        renderHistoryList();
        return session;
    }

    function getActiveSession() {
        return sessions.find(s => s.id === activeSessionId) || null;
    }

    function pushMessage(role, content) {
        const session = getActiveSession();
        if (!session) return;
        session.messages.push({ role, content });
        session.ts = Date.now();
        saveSessions();
    }

    function deleteSession(id) {
        sessions = sessions.filter(s => s.id !== id);
        saveSessions();
        if (activeSessionId === id) {
            activeSessionId = null;
            showHome();
        }
        renderHistoryList();
    }

    function clearAllHistory() {
        sessions = [];
        activeSessionId = null;
        saveSessions();
        renderHistoryList();
        showHome();
        showToast('success', 'History Cleared', 'All conversations have been deleted.');
    }

    function loadSession(id) {
        const session = sessions.find(s => s.id === id);
        if (!session) return;
        activeSessionId = id;
        el.chatMessages.innerHTML = '';
        el.topbarTitle.textContent = session.title;
        showChat();

        // Re-render all messages
        for (const msg of session.messages) {
            renderMessage(msg.role, msg.content, msg.role === 'model');
        }

        renderHistoryList();
        scrollToBottom();
    }

    // =====================================================================
    // HISTORY — Sidebar Rendering
    // =====================================================================
    function renderHistoryList() {
        if (!sessions.length) {
            el.historyList.innerHTML = `<div class="sidebar__history-empty"><i class="ph ph-chat-circle-dots" style="font-size:1.5rem;display:block;margin-bottom:0.5rem"></i>No conversations yet</div>`;
            return;
        }

        el.historyList.innerHTML = sessions.map(s => `
            <div class="history-item ${s.id === activeSessionId ? 'active' : ''}" data-id="${s.id}">
                <i class="ph ph-chat-circle history-item__icon"></i>
                <span class="history-item__text">${escapeHtml(s.title)}</span>
                <button class="history-item__delete" data-delete="${s.id}" aria-label="Delete chat" title="Delete">
                    <i class="ph ph-trash"></i>
                </button>
            </div>
        `).join('');

        // Bind clicks
        el.historyList.querySelectorAll('.history-item').forEach(item => {
            item.addEventListener('click', (e) => {
                if (e.target.closest('.history-item__delete')) return;
                loadSession(item.dataset.id);
                closeSidebar();
            });
        });

        el.historyList.querySelectorAll('.history-item__delete').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteSession(btn.dataset.delete);
            });
        });
    }

    // =====================================================================
    // CONVERSATION
    // =====================================================================
    function newChat() {
        if (abortCtrl) { abortCtrl.abort(); abortCtrl = null; }
        isStreaming = false;
        activeSessionId = null;
        el.chatMessages.innerHTML = '';
        el.chatInput.value = '';
        showHome();
        renderHistoryList();
        closeSidebar();
    }

    function startConversation(text) {
        createSession(text);
        el.chatMessages.innerHTML = '';
        showChat();
        addUserMessage(text);
        streamAIResponse();
    }

    function sendFollowUp(text) {
        addUserMessage(text);
        el.chatInput.value = '';
        resetHeight(el.chatInput);
        streamAIResponse();
    }

    function addUserMessage(text) {
        pushMessage('user', text);
        renderMessage('user', text);
    }

    // =====================================================================
    // MESSAGE RENDERING
    // =====================================================================

    /**
     * Protects LaTeX delimiters from markdown processing, runs marked,
     * then applies KaTeX auto-render to the resulting DOM element.
     */
    function renderMarkdownWithMath(element, rawText) {
        const mathBlocks = [];
        let protected_ = rawText;

        // Protect display math $$...$$ first
        protected_ = protected_.replace(/\$\$([\s\S]+?)\$\$/g, (_match, tex) => {
            const id = `%%MATH_BLOCK_${mathBlocks.length}%%`;
            mathBlocks.push({ id, tex, display: true });
            return id;
        });

        // Protect inline math $...$
        protected_ = protected_.replace(/\$([^$\n]+?)\$/g, (_match, tex) => {
            const id = `%%MATH_BLOCK_${mathBlocks.length}%%`;
            mathBlocks.push({ id, tex, display: false });
            return id;
        });

        let html = marked.parse(protected_);

        for (const block of mathBlocks) {
            try {
                const rendered = katex.renderToString(block.tex.trim(), {
                    displayMode: block.display,
                    throwOnError: false,
                    strict: false,
                });
                html = html.replace(block.id, rendered);
            } catch (_) {
                const delim = block.display ? '$$' : '$';
                html = html.replace(block.id, `${delim}${block.tex}${delim}`);
            }
        }

        element.innerHTML = html;

        if (typeof renderMathInElement === 'function') {
            try {
                renderMathInElement(element, {
                    delimiters: [
                        { left: '$$', right: '$$', display: true },
                        { left: '$', right: '$', display: false },
                        { left: '\\(', right: '\\)', display: false },
                        { left: '\\[', right: '\\]', display: true },
                    ],
                    throwOnError: false,
                });
            } catch (_) { /* ignore */ }
        }
    }

    function renderMessage(role, content, isMarkdown = false) {
        const wrapper = document.createElement('div');
        wrapper.className = `message message--${role === 'user' ? 'user' : 'ai'}`;

        const avatar = document.createElement('div');
        avatar.className = 'message__avatar';
        avatar.innerHTML = role === 'user'
            ? '<i class="ph ph-user" aria-hidden="true"></i>'
            : '<i class="ph ph-sparkle" aria-hidden="true"></i>';

        const bubble = document.createElement('div');
        bubble.className = 'message__bubble';

        if (isMarkdown) {
            renderMarkdownWithMath(bubble, content);
        } else {
            bubble.textContent = content;
        }

        wrapper.appendChild(avatar);
        wrapper.appendChild(bubble);
        el.chatMessages.appendChild(wrapper);
        scrollToBottom();
        return bubble;
    }

    function renderThinking() {
        const div = document.createElement('div');
        div.className = 'thinking-indicator';
        div.id = 'thinking-indicator';
        div.innerHTML = `<div class="thinking-dots"><span></span><span></span><span></span></div><span class="thinking-label">Thinking...</span>`;
        el.chatMessages.appendChild(div);
        scrollToBottom();
    }

    function removeThinking() {
        const t = document.getElementById('thinking-indicator');
        if (t) t.remove();
    }

    function renderError(text) {
        const wrapper = document.createElement('div');
        wrapper.className = 'message message--ai message--error';

        const avatar = document.createElement('div');
        avatar.className = 'message__avatar';
        avatar.style.background = 'var(--color-danger)';
        avatar.innerHTML = '<i class="ph ph-warning" aria-hidden="true"></i>';

        const bubble = document.createElement('div');
        bubble.className = 'message__bubble';
        bubble.textContent = text;

        wrapper.appendChild(avatar);
        wrapper.appendChild(bubble);
        el.chatMessages.appendChild(wrapper);
        scrollToBottom();
    }

    // =====================================================================
    // STREAMING SSE with 503 retry
    // =====================================================================
    const MAX_FRONTEND_RETRIES = 3;

    async function streamAIResponse(retryCount = 0) {
        isStreaming = true;
        toggleInputs(true);
        renderThinking();

        abortCtrl = new AbortController();
        let accumulated = '';
        let aiBubble = null;

        const session = getActiveSession();
        if (!session) return;

        try {
            const res = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ 
                    messages: session.messages,
                    document_id: uploadedFileId
                }),
                signal: abortCtrl.signal,
            });

            // Handle 503 / overloaded
            if (res.status === 503 || res.status === 429) {
                removeThinking();
                if (retryCount < MAX_FRONTEND_RETRIES) {
                    const wait = Math.min(20, 5 * (retryCount + 1));
                    showToast('warning', 'Model busy', `Retrying in ${wait}s (attempt ${retryCount + 1}/${MAX_FRONTEND_RETRIES})...`, wait * 1000);
                    setTimeout(() => streamAIResponse(retryCount + 1), wait * 1000);
                } else {
                    renderError('The AI model is currently overloaded. Please try again in a moment.');
                    finishStream('');
                }
                return;
            }

            if (!res.ok) {
                throw new Error(`Server error: ${res.status} ${res.statusText}`);
            }

            removeThinking();
            aiBubble = renderMessage('ai', '', false);
            aiBubble.classList.add('streaming-cursor');

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            while (true) {
                const { value, done } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                for (const line of lines) {
                    if (!line.startsWith('data: ')) continue;
                    const jsonStr = line.slice(6).trim();
                    if (!jsonStr) continue;

                    try {
                        const payload = JSON.parse(jsonStr);

                        if (payload.error) {
                            // Check for overloaded errors in the stream
                            if (/overloaded|503|capacity|quota|resource|unavailable/i.test(payload.error)) {
                                aiBubble.classList.remove('streaming-cursor');
                                if (retryCount < MAX_FRONTEND_RETRIES) {
                                    const wait = Math.min(20, 5 * (retryCount + 1));
                                    showToast('warning', 'Model busy', `Retrying in ${wait}s (attempt ${retryCount + 1}/${MAX_FRONTEND_RETRIES})...`, wait * 1000);
                                    setTimeout(() => streamAIResponse(retryCount + 1), wait * 1000);
                                } else {
                                    renderError('The AI model is currently overloaded. Please try again in a moment.');
                                    finishStream('');
                                }
                                return;
                            }
                            aiBubble.classList.remove('streaming-cursor');
                            renderError(payload.error);
                            finishStream(accumulated);
                            return;
                        }

                        if (payload.done) {
                            aiBubble.classList.remove('streaming-cursor');
                            finishStream(accumulated);
                            return;
                        }

                        if (payload.text) {
                            accumulated += payload.text;
                            renderMarkdownWithMath(aiBubble, accumulated);
                            scrollToBottom();
                        }
                    } catch (_) { /* skip malformed */ }
                }
            }

            if (aiBubble) aiBubble.classList.remove('streaming-cursor');
            finishStream(accumulated);

        } catch (err) {
            removeThinking();
            if (err.name === 'AbortError') {
                if (aiBubble) aiBubble.classList.remove('streaming-cursor');
            } else if (/overloaded|503|fetch/i.test(err.message)) {
                if (retryCount < MAX_FRONTEND_RETRIES) {
                    const wait = Math.min(20, 5 * (retryCount + 1));
                    showToast('warning', 'Model busy', `Retrying in ${wait}s (attempt ${retryCount + 1}/${MAX_FRONTEND_RETRIES})...`, wait * 1000);
                    setTimeout(() => streamAIResponse(retryCount + 1), wait * 1000);
                } else {
                    renderError('Connection failed after multiple attempts. Please try again.');
                    finishStream('');
                }
                return;
            } else {
                renderError(`Connection error: ${err.message}`);
            }
            finishStream(accumulated);
        }
    }

    function finishStream(text) {
        isStreaming = false;
        abortCtrl = null;
        toggleInputs(false);
        if (text) pushMessage('model', text);
        el.chatInput.focus();

        // Update title from first AI response if it's the first exchange
        const session = getActiveSession();
        if (session && session.messages.length === 2) {
            // Use first ~60 chars of user msg as title (already set)
            renderHistoryList();
        }
    }

    // =====================================================================
    // VOICE INPUT — Web Speech API
    // =====================================================================
    function setupVoice() {
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            // Hide voice buttons if not supported
            el.homeVoiceBtn.style.display = 'none';
            el.chatVoiceBtn.style.display = 'none';
            return;
        }

        recognition = new SpeechRecognition();
        recognition.continuous = false;
        recognition.interimResults = true;
        recognition.lang = 'en-US';
    }

    function toggleVoice(targetInput, btn) {
        if (!recognition) {
            showToast('error', 'Not Supported', 'Voice input is not supported in this browser.');
            return;
        }

        if (isRecording) {
            recognition.stop();
            return;
        }

        // Start recording
        isRecording = true;
        btn.classList.add('recording');

        recognition.onresult = (event) => {
            let transcript = '';
            for (let i = event.resultIndex; i < event.results.length; i++) {
                transcript += event.results[i][0].transcript;
            }
            targetInput.value = transcript;
            targetInput.dispatchEvent(new Event('input'));
        };

        recognition.onend = () => {
            isRecording = false;
            btn.classList.remove('recording');
            // Also remove from the other button
            el.homeVoiceBtn.classList.remove('recording');
            el.chatVoiceBtn.classList.remove('recording');
        };

        recognition.onerror = (event) => {
            isRecording = false;
            btn.classList.remove('recording');
            if (event.error !== 'aborted') {
                showToast('error', 'Voice Error', `Speech recognition error: ${event.error}`);
            }
        };

        recognition.start();
    }

    // =====================================================================
    // FILE UPLOAD — PDF RAG
    // =====================================================================
    async function handleFileUpload(e) {
        const file = e.target.files[0];
        if (!file) return;

        el.fileNameHome.textContent = file.name;
        el.fileNameChat.textContent = file.name;
        el.fileBadgeHome.style.display = 'flex';
        el.fileBadgeChat.style.display = 'flex';

        const formData = new FormData();
        formData.append('file', file);

        showToast('info', 'Uploading PDF...', `Extracting and generating embedding vectors. Please wait.`);
        toggleInputs(true); // Don't allow send while chunking

        try {
            const res = await fetch('/api/upload', {
                method: 'POST',
                body: formData
            });
            const data = await res.json();
            
            if (!res.ok) throw new Error(data.error || 'Upload failed');
            
            uploadedFileId = data.document_id;
            // Optionally, we could pre-fill the input with "I uploaded X, ..."
            showToast('success', 'RAG Ready', `Stored ${data.chunks} chunks from ${file.name}`);
        } catch (err) {
            // Clean up file UI without showing the misleading "File Removed" toast
            el.globalFileUpload.value = '';
            uploadedFileId = null;
            el.fileBadgeHome.style.display = 'none';
            el.fileBadgeChat.style.display = 'none';
            showToast('error', 'Upload Error', err.message);
        } finally {
            toggleInputs(false);
        }
    }

    function removeFile() {
        el.globalFileUpload.value = '';
        uploadedFileId = null;
        el.fileBadgeHome.style.display = 'none';
        el.fileBadgeChat.style.display = 'none';
        showToast('info', 'File Removed', 'PDF context has been cleared.');
    }

    // =====================================================================
    // TOAST NOTIFICATIONS
    // =====================================================================
    function showToast(type, title, desc, duration = 5000) {
        const iconMap = {
            warning: 'ph-warning-circle',
            error: 'ph-x-circle',
            success: 'ph-check-circle',
            info: 'ph-info',
        };

        const toast = document.createElement('div');
        toast.className = `toast toast--${type}`;
        toast.innerHTML = `
            <i class="ph ${iconMap[type] || iconMap.info} toast__icon"></i>
            <div class="toast__content">
                <div class="toast__title">${escapeHtml(title)}</div>
                <div class="toast__desc">${escapeHtml(desc)}</div>
            </div>
            <button class="toast__close" aria-label="Close"><i class="ph ph-x"></i></button>
        `;

        const closeBtn = toast.querySelector('.toast__close');
        closeBtn.addEventListener('click', () => removeToast(toast));

        el.toastContainer.appendChild(toast);

        if (duration > 0) {
            setTimeout(() => removeToast(toast), duration);
        }
    }

    function removeToast(toast) {
        if (!toast || !toast.parentNode) return;
        toast.classList.add('removing');
        setTimeout(() => toast.remove(), 300);
    }

    // =====================================================================
    // MODAL
    // =====================================================================
    function showModal() {
        el.confirmModal.style.display = 'flex';
    }

    function hideModal() {
        el.confirmModal.style.display = 'none';
    }

    // =====================================================================
    // HELPERS
    // =====================================================================
    function toggleInputs(disabled) {
        const sendBtns = document.querySelectorAll('.btn-send');
        sendBtns.forEach(b => b.disabled = disabled);
        el.chatInput.disabled = disabled;
    }

    function scrollToBottom() {
        el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
    }

    function autoGrowTextarea(ta) {
        if (!ta) return;
        ta.addEventListener('input', function () {
            this.style.height = 'auto';
            const h = this.scrollHeight;
            this.style.height = `${h}px`;
            this.style.overflowY = h >= 180 ? 'auto' : 'hidden';
        });
    }

    function resetHeight(ta) { ta.style.height = 'auto'; }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    // =====================================================================
    // PUBLIC
    // =====================================================================
    return { init };
})();
