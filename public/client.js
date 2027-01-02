// public/client.js

// Κρατάμε το ιστορικό στον client, καθώς ο server είναι stateless
const historyArray = [];

// --- INTERNATIONALIZATION (i18n) ---
const i18n = {
	el: {
		placeholders: [
			'Πες μου τη γνώμη σου...',
			'Τι σε απασχολεί σήμερα;',
			'Αναζήτησε την εσωτερική σου γαλήνη...',
			'Πες μου για την ημέρα σου...',
			'Μοιράσου τις βαθύτερες σκέψεις σου...'
		],
		thoughts: [
			'Σκέφτομαι...',
			'Αναζητώ την απάντηση...',
			'Ευθυγράμμιση δεδομένων...',
			'Ο Zen επεξεργάζεται...'
		],
		image_prompt_default: "Ανάλυσε αυτήν την εικόνα.",
		file_prefix: "🖼️ (Αρχείο: ",
		file_suffix: "): ",
		error_server: "❌ Σφάλμα Διακομιστή:",
		error_network: "❌ Σφάλμα Δικτύου:",
		thought_prefix: "Σκέψη:"
	},
	en: {
		placeholders: [
			'Tell me your thoughts...',
			'What is on your mind today?',
			'Seek your inner peace...',
			'Tell me about your day...',
			'Share your deepest reflections...'
		],
		thoughts: [
			'Thinking...',
			'Seeking answers...',
			'Aligning data...',
			'Zen is processing...'
		],
		image_prompt_default: "Analyze this image.",
		file_prefix: "🖼️ (File: ",
		file_suffix: "): ",
		error_server: "❌ Server Error:",
		error_network: "❌ Network Error:",
		thought_prefix: "Thought:"
	}
};

// Ανίχνευση γλώσσας (προεπιλογή el)
const userLang = navigator.language.startsWith('el') ? 'el': 'en';
const langData = i18n[userLang];


// Safe Markdown: escape first, then format. Raw HTML/scripts from the
// model stay inert; only http/https/mailto links become clickable.
function escapeHtml(t){return String(t??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function inlineMd(t){
  return escapeHtml(t)
    .replace(/`([^`]+)`/g,'<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g,'$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g,'<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
function renderMarkdown(src){
  const lines=String(src??'').split('\n'); let html='', list=null, code=false, codeBuf=[];
  const closeList=()=>{if(list){html+=`</${list}>`;list=null;}};
  for(const line of lines){
    if(/^```/.test(line.trim())){ if(code){html+=`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`;codeBuf=[];code=false;} else {closeList();code=true;} continue; }
    if(code){codeBuf.push(line);continue;}
    const h=line.match(/^(#{1,4})\s+(.*)$/);
    if(h){closeList();const n=Math.min(4,h[1].length+1);html+=`<h${n}>${inlineMd(h[2])}</h${n}>`;continue;}
    const ul=line.match(/^\s*[-*•]\s+(.*)$/), ol=line.match(/^\s*\d+[.)]\s+(.*)$/);
    if(ul||ol){const tag=ul?'ul':'ol'; if(list!==tag){closeList();html+=`<${tag}>`;list=tag;} html+=`<li>${inlineMd((ul||ol)[1])}</li>`;continue;}
    closeList();
    if(/^\s*(-{3,}|\*{3,})\s*$/.test(line)){html+='<hr>';continue;}
    if(line.trim()) html+=`<p>${inlineMd(line)}</p>`;
  }
  if(code) html+=`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`;
  closeList(); return html;
}
// Thought display mode, same three states as the app setting.
let thoughtMode=localStorage.getItem('zen_thought_mode')||'hidden';
if(!['hidden','open','never'].includes(thoughtMode)) thoughtMode='hidden';

// --- DOM ELEMENTS ---
const promptsContainer = document.querySelector('.prompt-list');
const searchInput = document.getElementById('search');
const askButton = document.getElementById('ask');
const imageButton = document.getElementById('image');
const fileInput = document.getElementById('image-upload');
const thoughtsButton = document.getElementById('thoughts');

// --- INITIALIZATION ---
function initialize() {
	// Τυχαίο placeholder
	const randomPlaceholder = langData.placeholders[Math.floor(Math.random() * langData.placeholders.length)];
	searchInput.placeholder = randomPlaceholder;
}

// Μετατροπή αρχείου σε Base64
function toBase64(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.readAsDataURL(file);
		reader.onload = () => resolve(reader.result);
		reader.onerror = error => reject(error);
	});
}

// --- CORE CHAT FUNCTION ---
async function sendChat(prompt, base64Image = null, fileName = null) {
	// Δημιουργία Li για την απάντηση (Loading State)
	const outputLi = document.createElement('li');
	outputLi.className = 'assistant-response';
	outputLi.id = 'loading';

	const randomThought = langData.thoughts[Math.floor(Math.random() * langData.thoughts.length)];
	const loadingThought=document.createElement('div');loadingThought.className='thought';loadingThought.textContent=randomThought;outputLi.appendChild(loadingThought);
	promptsContainer.appendChild(outputLi);
	promptsContainer.scrollTo(0, promptsContainer.scrollHeight);

	try {
		// Προετοιμασία payload
		const payload = {
			prompt: prompt,
			history: historyArray,
			thoughts: thoughtMode
		};

		if (base64Image) {
			// Καθαρισμός του Base64 prefix (data:image/jpeg;base64,) αν υπάρχει
			const cleanBase64 = base64Image.includes(',') ? base64Image.split(',')[1]: base64Image;
			payload.images = [cleanBase64];
			payload.mimeType = "image/jpeg";
		}

		// Κλήση στο API του Server
		const response = await fetch('/api/chat', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json'
			},
			body: JSON.stringify(payload)
		});

		const data = await response.json();

		if (!response.ok) {
			outputLi.textContent = `${langData.error_server} ${data.error || 'Unknown Error'}`;
			return;
		}

		// Structured thought field + safe Markdown answer.
		outputLi.innerHTML = '';
		if (data.thought && thoughtMode !== 'never') {
			const details = document.createElement('details');
			details.className = 'thought';
			if (thoughtMode === 'open') details.open = true;
			const summary = document.createElement('summary');
			summary.textContent = '💭 ' + langData.thought_prefix;
			const thoughtBody = document.createElement('div');
			thoughtBody.innerHTML = renderMarkdown(data.thought);
			details.append(summary, thoughtBody);
			outputLi.appendChild(details);
		}
		const answerBody = document.createElement('div');
		answerBody.className = 'answer';
		answerBody.innerHTML = renderMarkdown(data.text || '');
		outputLi.appendChild(answerBody);

		// Ενημέρωση ιστορικού με δομή 'parts' (μόνο αν δεν υπάρχει σφάλμα)
		const userText = base64Image ? `${langData.file_prefix}${fileName}${langData.file_suffix}${prompt}`: prompt;

		historyArray.push({
			role: 'user',
			parts: [{
				text: userText
			}]
		});

		historyArray.push({
			role: 'model',
			parts: [{
				text: data.text
			}]
		});

		// --- POSTMESSAGE ΣΤΟΝ BROWSER ---
		let functionState = null;
		let dataState = null;

		// 1. Έλεγχος αν ο server στέλνει έτοιμη και δομημένη τη λειτουργία
		if (data.function && data.data) {
			functionState = data.function;
			dataState = data.data;
		}
		// 2. Fallbacks για τις παλιές παραμέτρους (Theme & Search Engine)
		else if (data.setTheme) {
			functionState = "THEME";
			dataState = data.setTheme;
		} else if (data.setSearchEngine) {
			functionState = "SEARCH_ENGINE";
			dataState = data.setSearchEngine;
		}
		// 3. Νέα Προσθήκη για την Κλίμακα (Scale)
		else if (data.setScale !== undefined && data.setScale !== null) {
			functionState = "SCALE";
			dataState = String(data.setScale);
		}

		// Αποστολή του μηνύματος στον Parent Browser (index.js)
		if (window.parent) {
			window.parent.postMessage({
				type: 'OZON_ASSISTANT_RESPONSE',
				data: {
					text: data.text,
					token: data.token,
					data: dataState,
					function: functionState
				}
			}, window.location.origin);
		}

	} catch (error) {
		outputLi.textContent = `${langData.error_network} ${error.message}`;
	} finally {
		outputLi.removeAttribute('id');
		searchInput.value = "";
		searchInput.disabled = false;
		searchInput.classList.remove('shimmering');
		askButton.disabled = false;
		imageButton.disabled = false;
		initialize();
		promptsContainer.scrollTo(0, promptsContainer.scrollHeight);
	}
}

// --- EVENT LISTENERS ---

askButton.addEventListener('click', () => {
	const prompt = searchInput.value.trim();
	if (!prompt) return;

	searchInput.disabled = true;
	searchInput.classList.add('shimmering');
	askButton.disabled = true;
	imageButton.disabled = true;

	const userLi = document.createElement('li');
	userLi.className = 'user-prompt';
	userLi.textContent = prompt;
	promptsContainer.appendChild(userLi);

	sendChat(prompt);
});

searchInput.addEventListener('keydown', (e) => {
	if (e.key === 'Enter') askButton.click();
});

imageButton.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', async () => {
	const file = fileInput.files[0];
	if (!file) return;

	const prompt = searchInput.value.trim() || langData.image_prompt_default;
	const base64Image = await toBase64(file);

	const userLi = document.createElement('li');
	userLi.className = 'user-prompt';
	userLi.textContent = `${langData.file_prefix}${file.name}${langData.file_suffix}${prompt}`;
	promptsContainer.appendChild(userLi);

	searchInput.disabled = true;
	searchInput.classList.add('shimmering');
	askButton.disabled = true;
	imageButton.disabled = true;

	sendChat(prompt, base64Image, file.name);
	fileInput.value = ""; // Reset το input
});

thoughtsButton?.addEventListener('click', () => {
	thoughtMode = thoughtMode === 'hidden' ? 'open' : thoughtMode === 'open' ? 'never' : 'hidden';
	localStorage.setItem('zen_thought_mode', thoughtMode);
	thoughtsButton.style.opacity = thoughtMode === 'never' ? '.4' : '1';
	thoughtsButton.title = thoughtMode;
});
if (thoughtsButton) { thoughtsButton.style.opacity = thoughtMode === 'never' ? '.4' : '1'; thoughtsButton.title = thoughtMode; }

// Εκκίνηση κατά τη φόρτωση
initialize();
