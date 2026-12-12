#!/usr/bin/env python3
"""Servidor local da ficha LORD OF CRIAS - apenas Python padrão."""
from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / 'public'
DATA = ROOT / 'db'
DATABASE = DATA / 'personagens.sqlite3'
HOST = os.environ.get('LORD_HOST', '127.0.0.1')
PORT = int(os.environ.get('LORD_PORT', '8000'))
MAX_BODY = 2_500_000  # Retratos de até 1 MB e ficha inteira


def new_character():
    skills = [
        'Acrobacia', 'Adestramento', 'Artes', 'Arcana', 'Atletismo',
        'Atualidades', 'Ciências', 'Crime', 'Diplomacia', 'Enganação',
        'Fortitude', 'Furtividade', 'Iniciativa', 'Intimidação', 'Intuição',
        'Investigação', 'Luta', 'Medicina', 'Percepção', 'Pilotagem',
        'Pontaria', 'Profissão', 'Reflexos', 'Religião', 'Sobrevivência',
        'Tática', 'Tecnologia', 'Vontade'
    ]
    return {
        'schemaVersion': 1,
        'identity': {'name': '', 'className': '', 'race': '', 'portrait': ''},
        'attributes': {'FOR': 0, 'AGI': 0, 'VIG': 0, 'INT': 0, 'PRE': 0},
        'resources': {
            'defense': 0, 'lifeMax': 0, 'lifeCurrent': 0,
            'determinationMax': 0, 'determinationCurrent': 0,
            'movementMeters': 0, 'resistances': ''
        },
        'attacks': [],
        'skills': {name: 0 for name in skills},
        'inventory': [],
        'gold': 0,
        'carryMax': 0,
        'objectives': '',
        'abilities': [],
        'spells': []
    }


def connect():
    db = sqlite3.connect(DATABASE, timeout=15)
    db.row_factory = sqlite3.Row
    return db


def initialize():
    DATA.mkdir(parents=True, exist_ok=True)
    with connect() as db:
        db.execute('''CREATE TABLE IF NOT EXISTS personagens (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            dados TEXT NOT NULL,
            criado_em TEXT NOT NULL,
            atualizado_em TEXT NOT NULL
        )''')
        db.commit()


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def display_name(data):
    name = data.get('identity', {}).get('name', '') if isinstance(data.get('identity'), dict) else ''
    return str(name).strip()[:80] or 'Personagem sem nome'


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(PUBLIC), **kwargs)

    def log_message(self, fmt, *args):
        print('[LORD] %s - %s' % (self.address_string(), fmt % args))

    def json_response(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(body)

    def body_json(self):
        length = int(self.headers.get('Content-Length', '0'))
        if length <= 0 or length > MAX_BODY:
            raise ValueError('Dados ausentes ou arquivo muito grande (limite: 2,5 MB).')
        try:
            payload = json.loads(self.rfile.read(length))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise ValueError('O arquivo não contém JSON válido.') from exc
        if not isinstance(payload, dict):
            raise ValueError('A ficha precisa ser um objeto JSON.')
        data = payload.get('data', payload)
        if not isinstance(data, dict):
            raise ValueError('Dados de ficha inválidos.')
        for key in ('identity', 'attributes', 'resources', 'skills'):
            if not isinstance(data.get(key), dict):
                raise ValueError(f'A ficha precisa do campo {key}.')
        for key in ('attacks', 'inventory', 'abilities', 'spells'):
            if not isinstance(data.get(key), list):
                raise ValueError(f'A ficha precisa da lista {key}.')
        return data

    def character_id(self, path):
        match = re.fullmatch(r'/api/personagens/(\d+)', path)
        return int(match.group(1)) if match else None

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/api/saude':
            return self.json_response(200, {'ok': True, 'database': 'SQLite'})
        if path == '/api/personagens':
            with connect() as db:
                rows = db.execute('SELECT id, dados, atualizado_em FROM personagens ORDER BY atualizado_em DESC').fetchall()
            return self.json_response(200, {'characters': [
                {'id': row['id'], 'name': display_name(json.loads(row['dados'])), 'updatedAt': row['atualizado_em']}
                for row in rows
            ]})
        cid = self.character_id(path)
        if cid is not None:
            with connect() as db:
                row = db.execute('SELECT * FROM personagens WHERE id = ?', (cid,)).fetchone()
            if not row:
                return self.json_response(404, {'error': 'Personagem não encontrado.'})
            return self.json_response(200, {
                'id': row['id'], 'data': json.loads(row['dados']),
                'createdAt': row['criado_em'], 'updatedAt': row['atualizado_em']
            })
        if path.startswith('/api/'):
            return self.json_response(404, {'error': 'Rota não encontrada.'})
        return super().do_GET()

    def do_POST(self):
        if urlsplit(self.path).path != '/api/personagens':
            return self.json_response(404, {'error': 'Rota não encontrada.'})
        try:
            data = self.body_json()
        except (ValueError, TypeError) as exc:
            return self.json_response(400, {'error': str(exc)})
        now = utc_now()
        with connect() as db:
            cursor = db.execute(
                'INSERT INTO personagens (dados, criado_em, atualizado_em) VALUES (?, ?, ?)',
                (json.dumps(data, ensure_ascii=False), now, now)
            )
            db.commit()
            cid = cursor.lastrowid
        return self.json_response(201, {'id': cid, 'data': data, 'updatedAt': now})

    def do_PUT(self):
        cid = self.character_id(urlsplit(self.path).path)
        if cid is None:
            return self.json_response(404, {'error': 'Rota não encontrada.'})
        try:
            data = self.body_json()
        except (ValueError, TypeError) as exc:
            return self.json_response(400, {'error': str(exc)})
        now = utc_now()
        with connect() as db:
            cursor = db.execute(
                'UPDATE personagens SET dados = ?, atualizado_em = ? WHERE id = ?',
                (json.dumps(data, ensure_ascii=False), now, cid)
            )
            db.commit()
            changed = cursor.rowcount
        if not changed:
            return self.json_response(404, {'error': 'Personagem não encontrado.'})
        return self.json_response(200, {'id': cid, 'updatedAt': now})

    def do_DELETE(self):
        cid = self.character_id(urlsplit(self.path).path)
        if cid is None:
            return self.json_response(404, {'error': 'Rota não encontrada.'})
        with connect() as db:
            cursor = db.execute('DELETE FROM personagens WHERE id = ?', (cid,))
            db.commit()
            changed = cursor.rowcount
        if not changed:
            return self.json_response(404, {'error': 'Personagem não encontrado.'})
        return self.json_response(200, {'deleted': True})

    def translate_path(self, path):
        # SimpleHTTPRequestHandler já impede traversal; todos os arquivos estáticos são de public/.
        return super().translate_path(path)


if __name__ == '__main__':
    initialize()
    try:
        server = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        raise SystemExit(f'Não foi possível abrir a porta {PORT}: {exc}') from exc
    print('\n' + '=' * 59)
    print(' LORD OF CRIAS RPG | FICHA DIGITAL')
    print(f' Abra no navegador: http://{HOST}:{PORT}')
    print(f' Banco de dados: {DATABASE}')
    print(' Para parar o servidor, pressione Ctrl + C.')
    print('=' * 59 + '\n')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nServidor encerrado.')
    finally:
        server.server_close()
