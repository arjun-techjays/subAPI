"""pip install openai; run the gateway with npm start first."""
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.getenv("OPENAI_BASE_URL", "http://127.0.0.1:8787/v1"),
    api_key=os.getenv("OPENAI_API_KEY", "local-dev"),
    max_retries=0,
    timeout=150,
)
stream = client.chat.completions.create(
    model=os.getenv("OPENAI_MODEL", "codex"),
    messages=[{"role": "user", "content": "Explain dependency injection in two sentences."}],
    stream=True,
)
for chunk in stream:
    if chunk.choices:
        print(chunk.choices[0].delta.content or "", end="", flush=True)
print()
