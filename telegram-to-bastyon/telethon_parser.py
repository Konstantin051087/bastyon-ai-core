#!/usr/bin/env python3
"""
Telethon парсер для приватных каналов Telegram
Вызывается из плагина Obsidian через child_process
"""

import os
import sys
import json
from datetime import datetime
from telethon import TelegramClient
from telethon.sessions import StringSession

# === НАСТРОЙКИ (передаются через аргументы командной строки) ===
if len(sys.argv) < 6:
    print(json.dumps({"error": "Недостаточно аргументов. Использование: python3 telethon_parser.py <api_id> <api_hash> <channel_id> <output_folder> <posts_limit>"}))
    sys.exit(1)

API_ID = int(sys.argv[1])
API_HASH = sys.argv[2]
CHANNEL_ID = sys.argv[3]  # Например: -1004330811907
OUTPUT_FOLDER = sys.argv[4]
POSTS_LIMIT = int(sys.argv[5])

SESSION_FILE = os.path.join(os.path.dirname(__file__), 'telethon_session')

async def main():
    client = TelegramClient(SESSION_FILE, API_ID, API_HASH)
    await client.start()
    
    try:
        # Получаем канал
        entity = await client.get_entity(int(CHANNEL_ID))
        print(f"Подключились к каналу: {entity.title}")
        
        # Читаем последние посты
        posts = []
        async for message in client.iter_messages(entity, limit=POSTS_LIMIT):
            if not message.text:
                continue  # Пропускаем посты без текста
            
            posts.append({
                'id': message.id,
                'date': message.date.isoformat(),
                'text': message.text,
                'views': message.views or 0
            })
        
        # Сохраняем в Markdown
        saved = 0
        for post in posts:
            date = datetime.fromisoformat(post['date'])
            filename = f"{date.strftime('%Y-%m-%d')}_{post['id']}.md"
            filepath = os.path.join(OUTPUT_FOLDER, filename)
            
            # Пропускаем существующие файлы
            if os.path.exists(filepath):
                continue
            
            # Формируем Markdown с YAML-шапкой
            title = post['text'].split('\n')[0][:100] or f"Пост от {date.strftime('%d.%m.%Y')}"
            content = f"""---
title: "{title}"
status: draft
source: telegram
channel: {CHANNEL_ID}
telegram_id: {post['id']}
date: {post['date']}
views: {post['views']}
tags: []
txid: ""
published_at: ""
created_at: {datetime.now().isoformat()}
---

# {title}

{post['text']}

---
**Источник:** {CHANNEL_ID}
**Дата публикации:** {date.strftime('%d.%m.%Y, %H:%M')}
**Просмотры:** {post['views']}
"""
            
            with open(filepath, 'w', encoding='utf-8') as f:
                f.write(content)
            
            saved += 1
            print(f"✅ Сохранён: {filename}")
        
        print(f"\n🎉 Итого сохранено: {saved} постов")
        
    except Exception as e:
        print(f"❌ Ошибка: {str(e)}")
        sys.exit(1)
    finally:
        await client.disconnect()

import asyncio
asyncio.run(main())
