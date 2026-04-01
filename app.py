"""
Perplexity Clone — Flask Backend
Uses google-genai SDK with Gemini 2.5 Flash.
Serves the static frontend and provides a streaming /api/chat endpoint.
"""

import json
import time
import uuid
import numpy as np
from PyPDF2 import PdfReader
from flask import Flask, request, Response, send_from_directory, jsonify
from google import genai
from google.genai import types

# ---------------------------------------------------------------------------
# Configuration (with API Key Fallback)
# ---------------------------------------------------------------------------
API_KEYS = [
    "AIzaSyDI0tdvWZspSd6t_Qvjt2CC60jf4OLSSxo", # Primary
    "AIzaSyCBGo4gKs_iAkcqL_QLJguVXq5iGjsOG7o"  # Secondary
]

MODEL_ID = "gemini-2.5-flash"

current_key_index = 0

def get_client():
    """Returns a GenAI client using the current active key."""
    return genai.Client(api_key=API_KEYS[current_key_index % len(API_KEYS)])

def rotate_key():
    """Switches to the next API key in the list."""
    global current_key_index
    current_key_index += 1
    print(f"🔄 Switched to API Key {current_key_index % len(API_KEYS) + 1} due to rate limits.")

def is_overloaded_error(exc):
    """Check if an exception is a transient overload / rate-limit error."""
    msg = str(exc).lower()
    return any(kw in msg for kw in ["429", "503", "overloaded", "quota", "resource", "capacity", "unavailable"])

app = Flask(__name__, static_folder=".", static_url_path="")

# Simple In-Memory Store for RAG components
RAG_STORE = {}

def chunk_text(text, chunk_size=800, overlap=150):
    """Simple character-based chunking logic."""
    chunks = []
    start = 0
    while start < len(text):
        end = start + chunk_size
        chunks.append(text[start:end])
        start += chunk_size - overlap
    return chunks
# ---------------------------------------------------------------------------
# Static file serving
# ---------------------------------------------------------------------------
@app.route("/")
def serve_index():
    return send_from_directory(".", "index.html")


@app.route("/<path:filename>")
def serve_static(filename):
    return send_from_directory(".", filename)


# ---------------------------------------------------------------------------
# File Upload API — Reads PDF & Prepares RAG chunks
# ---------------------------------------------------------------------------
@app.route("/api/upload", methods=["POST"])
def upload_file():
    if 'file' not in request.files:
        return jsonify({"error": "No file part passed in request"}), 400
    file = request.files['file']
    if file.filename == '':
        return jsonify({"error": "No selected file"}), 400
    
    if file and file.filename.lower().endswith('.pdf'):
        try:
            reader = PdfReader(file)
            text = ""
            for page in reader.pages:
                page_text = page.extract_text()
                if page_text:
                    text += page_text + "\n"
            
            if not text.strip():
                return jsonify({"error": "Could not extract readable text from this PDF."}), 400
                
            chunks = chunk_text(text)
            
            # Generate embeddings for all chunks via Gemini (with fallback)
            try:
                client = get_client()
                embeddings_resp = client.models.embed_content(
                    model='gemini-embedding-001',
                    contents=chunks
                )
            except Exception as e:
                if "429" in str(e) or "quota" in str(e).lower():
                    rotate_key()
                    client = get_client()
                    embeddings_resp = client.models.embed_content(
                        model='gemini-embedding-001',
                        contents=chunks
                    )
                else:
                    raise e
            
            # Convert values to numpy arrays for fast cosine similarity later
            vectors = [np.array(e.values) for e in embeddings_resp.embeddings]
            
            doc_id = str(uuid.uuid4())
            RAG_STORE[doc_id] = {
                "chunks": chunks,
                "vectors": vectors,
                "filename": file.filename
            }
            
            return jsonify({
                "document_id": doc_id,
                "chunks": len(chunks)
            })
            
        except Exception as e:
            return jsonify({"error": f"Error parsing PDF: {str(e)}"}), 500
            
    return jsonify({"error": "Invalid file format, only PDF allowed"}), 400


# ---------------------------------------------------------------------------
# Chat API — streaming Server-Sent Events (SSE)
# ---------------------------------------------------------------------------
@app.route("/api/chat", methods=["POST"])
def chat():
    """
    Expects JSON body:
    {
        "messages": [
            {"role": "user", "content": "Hello"},
            {"role": "model", "content": "Hi there!"},
            {"role": "user", "content": "What is Flask?"}
        ]
    }
    Streams the response back as SSE events.
    """
    data = request.get_json(silent=True)
    if not data or "messages" not in data:
        return jsonify({"error": "Request body must contain 'messages' array."}), 400

    raw_messages = data["messages"]

    # Build the history for Gemini: all messages except the last one
    history = []
    for msg in raw_messages[:-1]:
        history.append(
            types.Content(
                role=msg["role"],
                parts=[types.Part.from_text(text=msg["content"])],
            )
        )

    # The final user message is the new prompt
    user_prompt = raw_messages[-1]["content"]

    # --- RAG Injection ---
    document_id = data.get("document_id")
    rag_context = ""
    
    if document_id and document_id in RAG_STORE:
        doc = RAG_STORE[document_id]
        try:
            # Embed user prompt to find matching text (with fallback)
            try:
                client = get_client()
                prompt_resp = client.models.embed_content(
                    model='gemini-embedding-001',
                    contents=user_prompt
                )
            except Exception as e:
                if "429" in str(e) or "quota" in str(e).lower():
                    rotate_key()
                    client = get_client()
                    prompt_resp = client.models.embed_content(
                        model='gemini-embedding-001',
                        contents=user_prompt
                    )
                else:
                    raise e
            prompt_vec = np.array(prompt_resp.embeddings[0].values)
            
            # Calculate cosine similarity
            similarities = []
            for vec in doc["vectors"]:
                sim = np.dot(prompt_vec, vec) / (np.linalg.norm(prompt_vec) * np.linalg.norm(vec))
                similarities.append(sim)
                
            # Grab top 3 chunks
            top_indices = np.argsort(similarities)[-3:][::-1]
            top_chunks = [doc["chunks"][i] for i in top_indices]
            
            rag_context = f"\n\n--- EXTRACTED CONTEXT FROM UPLOADED PDF ({doc['filename']}) ---\n"
            rag_context += "\n\n...\n\n".join(top_chunks)
            rag_context += "\n---------------------------\n"
            rag_context += "Use the above context to answer the user's query if relevant. If the context doesn't contain the answer, say so.\n"
        except Exception as e:
            print(f"RAG Error: {e}")
            pass # Fail gracefully if embedding limits are hit
    
    # System instruction — shapes the persona
    system_instruction = (
        "You are Perplexity, a helpful AI assistant. "
        "Provide clear, accurate, and well-structured answers. "
        "Use markdown formatting when appropriate for readability. "
        "Be concise but thorough.\n\n"
        "CRITICAL MATH FORMATTING RULES:\n"
        "- ALWAYS use LaTeX notation for mathematical equations.\n"
        "- Use $...$ for inline math.\n"
        "- Use $$...$$ for display math (block equations on their own lines).\n"
        "- Make sure complex equations (like fractions, integrals, matrices) are always put in a $$ block.\n"
    ) + rag_context

    def generate():
        """Generator that yields SSE events from Gemini streaming response."""
        MAX_RETRIES = 3
        last_error = None

        for attempt in range(MAX_RETRIES):
            try:
                # Rotate API key on failure, always use gemini-2.5-flash
                if attempt > 0:
                    rotate_key()
                    wait_secs = min(2 ** attempt, 8)
                    print(f"⏳ Retry {attempt}/{MAX_RETRIES} with Key {current_key_index % len(API_KEYS) + 1}, waiting {wait_secs}s...")
                    time.sleep(wait_secs)

                client = get_client()
                response = client.models.generate_content_stream(
                    model=MODEL_ID,
                    contents=[
                        *history,
                        types.Content(
                            role="user",
                            parts=[types.Part.from_text(text=user_prompt)],
                        ),
                    ],
                    config=types.GenerateContentConfig(
                        system_instruction=system_instruction,
                        temperature=0.7,
                        top_p=0.95,
                        max_output_tokens=8192,
                    ),
                )

                for chunk in response:
                    if chunk.text:
                        payload = json.dumps({"text": chunk.text})
                        yield f"data: {payload}\n\n"

                # Signal completion
                yield f"data: {json.dumps({'done': True})}\n\n"
                return  # Success — exit the retry loop

            except Exception as exc:
                last_error = exc
                if is_overloaded_error(exc) and attempt < MAX_RETRIES - 1:
                    print(f"⚠️ Attempt {attempt+1} failed ({exc}), will retry...")
                    continue  # Retry
                else:
                    break  # Non-retryable or last attempt

        # All retries exhausted
        error_payload = json.dumps({"error": str(last_error)})
        yield f"data: {error_payload}\n\n"

    return Response(generate(), mimetype="text/event-stream")


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    print("\n  🚀 Perplexity Clone running at http://localhost:5000\n")
    app.run(host="0.0.0.0", port=5000, debug=True)
