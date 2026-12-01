// npm install openai (in your application)
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: process.env.OPENAI_BASE_URL || 'http://127.0.0.1:8787/v1',
  apiKey: process.env.OPENAI_API_KEY || 'local-dev',
  maxRetries: 0,
  timeout: 150000,
});
const result = await client.chat.completions.create({
  model: process.env.OPENAI_MODEL || 'codex',
  messages: [{ role: 'user', content: 'Say hello in one sentence.' }],
});
console.log(result.choices[0].message.content);
