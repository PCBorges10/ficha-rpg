#!/usr/bin/env python3
"""LORD OF CRIAS: fichas privadas, contas e convites, só com Python + SQLite.

NÃO abra uma porta do roteador. Use o servidor apenas no loopback e,
quando estiver pronto, um túnel HTTPS (Cloudflare) para acesso remoto.
"""
from __future__ import annotations

import hashlib
import logging
import hmac
import ipaddress
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timezone
from http.cookies import SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / 'public'
DATA = ROOT / 'db'
DATABASE = DATA / 'personagens.sqlite3'
HOST = '127.0.0.1'  # O servidor não deve escutar diretamente na internet.
PORT = int(os.environ.get('LORD_PORT', '8000'))
MAX_BODY = 2_500_000
SESSION_SECONDS = 60 * 60 * 24 * 3
HASH_ITERATIONS = 600_000
USERNAME_RE = re.compile(r'^[a-zA-Z0-9_.-]{3,24}$')
LOGIN_ATTEMPTS = {}
LOGIN_LOCK = threading.Lock()
BACKUP_DIR = ROOT.parent / 'BACKUP_LORD_OF_CRIAS_AUTOMATICO'
BACKUP_KEEP = 14


def connect():
    db = sqlite3.connect(DATABASE, timeout=15)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    return db


def initialize():
    DATA.mkdir(parents=True, exist_ok=True)
    with connect() as db:
        db.execute('''CREATE TABLE IF NOT EXISTS usuarios (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            nome TEXT NOT NULL UNIQUE COLLATE NOCASE,
            sal TEXT NOT NULL,
            hash_senha TEXT NOT NULL,
            papel TEXT NOT NULL CHECK (papel IN ('mestre', 'jogador')),
            criado_em TEXT NOT NULL
        )''')
        db.execute('''CREATE TABLE IF NOT EXISTS sessoes (
            hash_token TEXT PRIMARY KEY,
            usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
            expira_em INTEGER NOT NULL
        )''')
        db.execute('''CREATE TABLE IF NOT EXISTS convites (
            hash_codigo TEXT PRIMARY KEY,
            criado_por INTEGER NOT NULL REFERENCES usuarios(id),
            criado_em TEXT NOT NULL,
            usado_por INTEGER REFERENCES usuarios(id)
        )''')
        db.execute('''CREATE TABLE IF NOT EXISTS personagens (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            dados TEXT NOT NULL,
            criado_em TEXT NOT NULL,
            atualizado_em TEXT NOT NULL,
            dono_id INTEGER REFERENCES usuarios(id)
        )''')
        cols = {row['name'] for row in db.execute('PRAGMA table_info(personagens)')}
        if 'dono_id' not in cols:
            db.execute('ALTER TABLE personagens ADD COLUMN dono_id INTEGER REFERENCES usuarios(id)')
        db.execute('CREATE INDEX IF NOT EXISTS idx_personagens_dono ON personagens(dono_id)')
        db.execute('CREATE INDEX IF NOT EXISTS idx_sessoes_user ON sessoes(usuario_id)')
        db.commit()


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def display_name(data):
    identity = data.get('identity', {})
    name = identity.get('name', '') if isinstance(identity, dict) else ''
    return str(name).strip()[:80] or 'Personagem sem nome'


def password_hash(password, salt):
    return hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), bytes.fromhex(salt), HASH_ITERATIONS).hex()


def is_limited(username):
    """Limita palpites por usuário e também o total de ataques ao servidor.

    Não confia em X-Forwarded-For: cabeçalhos externos podem ser forjados,
    e o túnel normalmente se conecta pelo endereço 127.0.0.1.
    """
    now = time.time()
    with LOGIN_LOCK:
        for key in (('usuario', username.lower()), ('global',)):
            LOGIN_ATTEMPTS[key] = [v for v in LOGIN_ATTEMPTS.get(key, ()) if now - v < 600]
        return (len(LOGIN_ATTEMPTS[('usuario', username.lower())]) >= 10 or
                len(LOGIN_ATTEMPTS[('global',)]) >= 100)


def register_failed(username):
    now = time.time()
    with LOGIN_LOCK:
        for key in (('usuario', username.lower()), ('global',)):
            LOGIN_ATTEMPTS.setdefault(key, []).append(now)
        # O limite global também impede crescimento excessivo em ataques comuns.
        if len(LOGIN_ATTEMPTS) > 4000:
            for key in list(LOGIN_ATTEMPTS):
                LOGIN_ATTEMPTS[key] = [v for v in LOGIN_ATTEMPTS[key] if now-v < 600]
                if not LOGIN_ATTEMPTS[key]:
                    del LOGIN_ATTEMPTS[key]


def clear_failed(username):
    with LOGIN_LOCK:
        LOGIN_ATTEMPTS.pop(('usuario', username.lower()), None)


def backup_database():
    """Backup online consistente do SQLite; pode ser executado com usuários ativos."""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    filename = f'personagens_{datetime.now().strftime("%Y-%m-%d")}.sqlite3'
    destination = BACKUP_DIR / filename
    if destination.exists():
        return False
    temporary = BACKUP_DIR / (filename + '.tmp')
    try:
        with connect() as original, sqlite3.connect(temporary) as backup:
            original.backup(backup)
        with sqlite3.connect(temporary) as check:
            result = check.execute('PRAGMA integrity_check').fetchone()[0]
            if result != 'ok':
                raise OSError('Falha no teste de integridade do backup: ' + str(result))
        os.replace(temporary, destination)
        copies = sorted(BACKUP_DIR.glob('personagens_????-??-??.sqlite3'))
        for old in copies[:-BACKUP_KEEP]:
            old.unlink()
        print(f'[LORD] Backup do SQLite criado: {destination}')
        return True
    finally:
        if temporary.exists():
            temporary.unlink()


def automatic_backups():
    while True:
        try:
            backup_database()
        except Exception:
            logging.exception('Não foi possível criar o backup do LORD OF CRIAS')
        time.sleep(3600)


def safe_json(data):
    for key in ('identity', 'attributes', 'resources', 'skills'):
        if not isinstance(data.get(key), dict):
            raise ValueError(f'A ficha precisa do campo {key}.')
    for key in ('attacks', 'inventory', 'abilities', 'spells'):
        if not isinstance(data.get(key), list):
            raise ValueError(f'A ficha precisa da lista {key}.')
    return data


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(PUBLIC), **kwargs)

    def setup(self):
        super().setup()
        # Evita conexões que ficam presas indefinidamente com dados incompletos.
        self.connection.settimeout(20)

    def log_message(self, fmt, *args):
        print('[LORD] %s - %s' % (self.address_string(), fmt % args))

    def end_headers(self):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'same-origin')
        self.send_header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        super().end_headers()

    def json_response(self, status, payload, cookie=None):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        if cookie is not None:
            self.send_header('Set-Cookie', cookie)
        self.end_headers()
        self.wfile.write(body)

    def body_json(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except (TypeError, ValueError):
            raise ValueError('Cabeçalho Content-Length inválido.')
        if length <= 0 or length > MAX_BODY:
            raise ValueError('Dados ausentes ou arquivo muito grande.')
        try:
            data = json.loads(self.rfile.read(length))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ValueError('JSON inválido.')
        if not isinstance(data, dict):
            raise ValueError('O conteúdo deve ser um objeto JSON.')
        return data

    def valid_origin(self):
        if self.headers.get('Sec-Fetch-Site', '').lower() == 'cross-site':
            return False
        source = self.headers.get('Origin') or self.headers.get('Referer')
        if not source:
            return True  # Clientes sem navegador; a sessão ainda é exigida.
        parsed = urlsplit(source)
        return parsed.scheme in ('http', 'https') and parsed.netloc.lower() == self.headers.get('Host', '').lower()

    def locally_opened(self):
        try:
            loopback = ipaddress.ip_address(self.client_address[0]).is_loopback
        except ValueError:
            loopback = False
        hostname = self.headers.get('Host', '').split(':')[0].lower()
        return loopback and hostname in ('localhost', '127.0.0.1')

    def session_user(self):
        raw = self.headers.get('Cookie', '')
        try:
            jar = SimpleCookie()
            jar.load(raw)
            token = jar['lord_sessao'].value if 'lord_sessao' in jar else ''
        except Exception:
            token = ''
        if not token or not re.fullmatch(r'[0-9a-f]{64}', token):
            return None
        digest = hashlib.sha256(token.encode('ascii')).hexdigest()
        with connect() as db:
            row = db.execute('''SELECT u.id, u.nome, u.papel FROM sessoes s
                JOIN usuarios u ON s.usuario_id=u.id
                WHERE s.hash_token=? AND s.expira_em>?''', (digest, int(time.time()))).fetchone()
        return dict(row) if row else None

    def require_login(self):
        user = self.session_user()
        if not user:
            self.json_response(401, {'error': 'Entre na sua conta para continuar.'})
        return user

    def cookie_value(self, token, clear=False):
        # Cloudflare entrega HTTPS ao jogador; localmente usamos HTTP em 127.0.0.1.
        hostname = self.headers.get('Host', '').split(':')[0].lower()
        secure = (self.headers.get('X-Forwarded-Proto', '').lower() == 'https' or
                  hostname.endswith('.ts.net') or hostname.endswith('.trycloudflare.com'))
        parts = [f'lord_sessao={token}', 'Path=/', 'HttpOnly', 'SameSite=Strict']
        if secure:
            parts.append('Secure')
        if clear:
            parts.append('Max-Age=0')
        else:
            parts.append(f'Max-Age={SESSION_SECONDS}')
        return '; '.join(parts)

    def create_session(self, db, user_id):
        token = secrets.token_hex(32)
        digest = hashlib.sha256(token.encode('ascii')).hexdigest()
        db.execute('DELETE FROM sessoes WHERE expira_em <= ?', (int(time.time()),))
        db.execute('INSERT INTO sessoes (hash_token,usuario_id,expira_em) VALUES (?,?,?)',
                   (digest, user_id, int(time.time()) + SESSION_SECONDS))
        # Mantém no máximo cinco sessões por conta, preservando as mais novas.
        db.execute('''DELETE FROM sessoes WHERE usuario_id=? AND hash_token NOT IN (
            SELECT hash_token FROM sessoes WHERE usuario_id=?
            ORDER BY expira_em DESC, rowid DESC LIMIT 5
        )''', (user_id, user_id))
        return token

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/api/saude':
            return self.json_response(200, {'ok': True})
        if path == '/api/config':
            with connect() as db:
                count = db.execute('SELECT COUNT(*) FROM usuarios').fetchone()[0]
            return self.json_response(200, {'criarMestre': count == 0 and self.locally_opened()})
        if path == '/api/conta':
            user = self.require_login()
            if user:
                return self.json_response(200, {'user': user})
            return
        if path.startswith('/api/'):
            user = self.require_login()
            if not user:
                return
            if path == '/api/personagens':
                with connect() as db:
                    if user['papel'] == 'mestre':
                        rows = db.execute('''SELECT p.id,p.dados,p.atualizado_em,u.nome AS dono
                            FROM personagens p LEFT JOIN usuarios u ON p.dono_id=u.id
                            ORDER BY p.atualizado_em DESC''').fetchall()
                    else:
                        rows = db.execute('''SELECT p.id,p.dados,p.atualizado_em,u.nome AS dono
                            FROM personagens p LEFT JOIN usuarios u ON p.dono_id=u.id
                            WHERE p.dono_id=? ORDER BY p.atualizado_em DESC''', (user['id'],)).fetchall()
                return self.json_response(200, {'characters': [
                    {'id': row['id'], 'name': display_name(json.loads(row['dados'])),
                     'updatedAt': row['atualizado_em'], 'owner': row['dono'] or 'Sem dono'}
                    for row in rows
                ]})
            match = re.fullmatch(r'/api/personagens/(\d+)', path)
            if match:
                cid = int(match.group(1))
                with connect() as db:
                    row = db.execute('SELECT * FROM personagens WHERE id=?', (cid,)).fetchone()
                if not row or (user['papel'] != 'mestre' and row['dono_id'] != user['id']):
                    return self.json_response(404, {'error': 'Ficha não encontrada.'})
                return self.json_response(200, {'id': row['id'], 'data': json.loads(row['dados']),
                    'createdAt': row['criado_em'], 'updatedAt': row['atualizado_em']})
            return self.json_response(404, {'error': 'Rota não encontrada.'})
        return super().do_GET()

    def do_POST(self):
        path = urlsplit(self.path).path
        if not self.valid_origin():
            return self.json_response(403, {'error': 'Origem da requisição não permitida.'})
        try:
            payload = self.body_json()
        except ValueError as e:
            return self.json_response(400, {'error': str(e)})

        if path == '/api/registrar':
            username = str(payload.get('username', '')).strip()
            password = str(payload.get('password', ''))
            invite = str(payload.get('invite', '')).strip()
            if not USERNAME_RE.fullmatch(username):
                return self.json_response(400, {'error': 'Usuário: 3 a 24 caracteres, apenas letras, números, ponto, hífen e _. '})
            if len(password) < 10 or len(password) > 200:
                return self.json_response(400, {'error': 'A senha precisa ter de 10 a 200 caracteres.'})
            with connect() as db:
                db.execute('BEGIN IMMEDIATE')
                exists = db.execute('SELECT COUNT(*) FROM usuarios').fetchone()[0]
                if exists == 0:
                    if not self.locally_opened():
                        return self.json_response(403, {'error': 'O mestre precisa criar a primeira conta no próprio PC.'})
                    role = 'mestre'
                    invite_digest = None
                else:
                    role = 'jogador'
                    invite_digest = hashlib.sha256(invite.encode('utf-8')).hexdigest()
                    matching = db.execute('SELECT 1 FROM convites WHERE hash_codigo=? AND usado_por IS NULL',
                                          (invite_digest,)).fetchone()
                    if not matching:
                        return self.json_response(403, {'error': 'Convite inválido ou já utilizado.'})
                # Não gasta CPU calculando hash para convites inválidos.
                salt = secrets.token_hex(16)
                phash = password_hash(password, salt)
                try:
                    cursor = db.execute('INSERT INTO usuarios (nome,sal,hash_senha,papel,criado_em) VALUES (?,?,?,?,?)',
                                        (username, salt, phash, role, utc_now()))
                except sqlite3.IntegrityError:
                    return self.json_response(409, {'error': 'Esse nome de usuário já existe.'})
                uid = cursor.lastrowid
                if role == 'mestre':
                    # Fichas do SQLite antigo passam a pertencer ao mestre, sem apagar nada.
                    db.execute('UPDATE personagens SET dono_id=? WHERE dono_id IS NULL', (uid,))
                else:
                    db.execute('UPDATE convites SET usado_por=? WHERE hash_codigo=? AND usado_por IS NULL',
                               (uid, invite_digest))
                token = self.create_session(db, uid)
                db.commit()
            return self.json_response(201, {'user': {'id': uid, 'nome': username, 'papel': role}},
                                      cookie=self.cookie_value(token))

        if path == '/api/entrar':
            username = str(payload.get('username', '')).strip()
            password = str(payload.get('password', ''))
            if is_limited(username):
                return self.json_response(429, {'error': 'Muitas tentativas. Tente novamente em alguns minutos.'})
            with connect() as db:
                row = db.execute('SELECT * FROM usuarios WHERE nome=? COLLATE NOCASE', (username,)).fetchone()
                salt = row['sal'] if row else '00' * 16
                expected = row['hash_senha'] if row else '00' * 32
                actual = password_hash(password[:201], salt)
                if not (row and hmac.compare_digest(actual, expected)):
                    register_failed(username)
                    return self.json_response(401, {'error': 'Usuário ou senha incorretos.'})
                clear_failed(username)
                token = self.create_session(db, row['id'])
                db.commit()
                return self.json_response(200, {'user': {'id': row['id'], 'nome': row['nome'], 'papel': row['papel']}},
                                          cookie=self.cookie_value(token))

        user = self.require_login()
        if not user:
            return
        if path == '/api/sair':
            raw = self.headers.get('Cookie', '')
            jar = SimpleCookie()
            try:
                jar.load(raw)
                token = jar['lord_sessao'].value if 'lord_sessao' in jar else ''
            except Exception:
                token = ''
            if token:
                with connect() as db:
                    db.execute('DELETE FROM sessoes WHERE hash_token=?',
                               (hashlib.sha256(token.encode('ascii')).hexdigest(),))
                    db.commit()
            return self.json_response(200, {'ok': True}, cookie=self.cookie_value('', clear=True))
        if path == '/api/convites':
            if user['papel'] != 'mestre':
                return self.json_response(403, {'error': 'Apenas o mestre pode gerar convites.'})
            code = 'LOC-' + secrets.token_urlsafe(18)
            digest = hashlib.sha256(code.encode('utf-8')).hexdigest()
            with connect() as db:
                db.execute('INSERT INTO convites (hash_codigo,criado_por,criado_em) VALUES (?,?,?)',
                           (digest, user['id'], utc_now()))
                db.commit()
            return self.json_response(201, {'invite': code})
        if path == '/api/personagens':
            data = payload.get('data', payload)
            if not isinstance(data, dict):
                return self.json_response(400, {'error': 'Ficha inválida.'})
            try:
                safe_json(data)
            except ValueError as e:
                return self.json_response(400, {'error': str(e)})
            now = utc_now()
            with connect() as db:
                cursor = db.execute('''INSERT INTO personagens (dados,criado_em,atualizado_em,dono_id)
                    VALUES (?,?,?,?)''', (json.dumps(data, ensure_ascii=False), now, now, user['id']))
                db.commit()
            return self.json_response(201, {'id': cursor.lastrowid, 'data': data, 'updatedAt': now})
        return self.json_response(404, {'error': 'Rota não encontrada.'})

    def do_PUT(self):
        if not self.valid_origin():
            return self.json_response(403, {'error': 'Origem da requisição não permitida.'})
        user = self.require_login()
        if not user:
            return
        match = re.fullmatch(r'/api/personagens/(\d+)', urlsplit(self.path).path)
        if not match:
            return self.json_response(404, {'error': 'Rota não encontrada.'})
        try:
            payload = self.body_json()
            data = payload.get('data', payload)
            if not isinstance(data, dict):
                raise ValueError('Ficha inválida.')
            safe_json(data)
        except ValueError as e:
            return self.json_response(400, {'error': str(e)})
        now = utc_now()
        with connect() as db:
            if user['papel'] == 'mestre':
                cursor = db.execute('UPDATE personagens SET dados=?, atualizado_em=? WHERE id=?',
                                    (json.dumps(data, ensure_ascii=False), now, int(match.group(1))))
            else:
                cursor = db.execute('UPDATE personagens SET dados=?, atualizado_em=? WHERE id=? AND dono_id=?',
                                    (json.dumps(data, ensure_ascii=False), now, int(match.group(1)), user['id']))
            db.commit()
        if not cursor.rowcount:
            return self.json_response(404, {'error': 'Ficha não encontrada ou sem permissão.'})
        return self.json_response(200, {'id': int(match.group(1)), 'updatedAt': now})

    def do_DELETE(self):
        if not self.valid_origin():
            return self.json_response(403, {'error': 'Origem da requisição não permitida.'})
        user = self.require_login()
        if not user:
            return
        match = re.fullmatch(r'/api/personagens/(\d+)', urlsplit(self.path).path)
        if not match:
            return self.json_response(404, {'error': 'Rota não encontrada.'})
        with connect() as db:
            if user['papel'] == 'mestre':
                cursor = db.execute('DELETE FROM personagens WHERE id=?', (int(match.group(1)),))
            else:
                cursor = db.execute('DELETE FROM personagens WHERE id=? AND dono_id=?',
                                    (int(match.group(1)), user['id']))
            db.commit()
        if not cursor.rowcount:
            return self.json_response(404, {'error': 'Ficha não encontrada ou sem permissão.'})
        return self.json_response(200, {'deleted': True})


if __name__ == '__main__':
    initialize()
    try:
        server = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        raise SystemExit(f'Não foi possível abrir a porta {PORT}: {exc}') from exc
    print('\n' + '=' * 62)
    print(' LORD OF CRIAS | CONTAS PRIVADAS + CONVITES')
    print(f' Abra no próprio PC: http://{HOST}:{PORT}')
    print(f' SQLite: {DATABASE}')
    print(' Crie primeiro a conta do MESTRE neste PC.')
    print(' Não publique um túnel antes de testar as contas e permissões.')
    print(f' Backups diários: {BACKUP_DIR}')
    print(' Para parar: Ctrl + C')
    print('=' * 62 + '\n')
    threading.Thread(target=automatic_backups, daemon=True, name='backup-sqlite').start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nServidor encerrado.')
    finally:
        server.server_close()
