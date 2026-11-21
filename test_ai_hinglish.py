import json
import urllib.request

urdu_text = "اسی سین میں اور وہ بھی صرف ایک نئی دو نئی تین نئی چار نئی کتنے کریکٹرز! تو شو کے کریٹر نے جو فزیکل محنت کری ہوئی ہے نہ وہ دیکھ کر کافی اچھا لگا مجھے"

# Let's call Astra AI at https://api.xingchiapi.com/v1/chat/completions
api_key = "sk-3e06e25b3e6c397bbfa122a9a1523bab7b9766cec5eb2369c78b411f62fbfaf4"
headers = {
    "Authorization": f"Bearer {api_key}",
    "Content-Type": "application/json",
    "User-Agent": "opencode/1.0.0"
}
body = {
    "model": "gpt-6.1-sol",
    "messages": [
        {"role": "system", "content": "You are a professional subtitle translator. Convert the input Hindi/Urdu text into clean, natural Roman Hinglish (English alphabet words like 'bhai', 'kya', 'scene', 'mein'). Output ONLY the Roman Hinglish text, in uppercase, with no punctuation or explanation."},
        {"role": "user", "content": urdu_text}
    ],
    "temperature": 0.2
}
req = urllib.request.Request("https://api.xingchiapi.com/v1/chat/completions", headers=headers, data=json.dumps(body).encode())
with urllib.request.urlopen(req) as resp:
    res = json.loads(resp.read().decode())
    print("AI Hinglish Translation:", res["choices"][0]["message"]["content"].strip())
