LORD OF CRIAS RPG - FICHA DIGITAL (MVP LOCAL)
========================================

O QUE VOCE RECEBE
- Frontend: public/index.html, public/style.css e public/app.js
- Backend: servidor.py (API em Python sem dependencias extras)
- Banco de dados: SQLite, criado automaticamente em db/personagens.sqlite3
- Fichas com nome, classe, raca, imagem, atributos, vida, determinacao,
  defesa, resistencias, ataques, pericias, inventario, ouro,
  objetivos, habilidades e magias.
- Autosave, varias fichas, exportacao/importacao JSON e rolagem de d20.

COMO ABRIR
1. Tenha Python 3 instalado (https://www.python.org/downloads/).
   No Windows, marque a opcao "Add Python to PATH" na instalacao.
2. Extraia o ZIP e abra a pasta LORD_OF_CRIAS_SITE.
3. Windows: clique duas vezes em iniciar_windows.bat.
   Mac/Linux: no terminal da pasta, digite: python3 servidor.py
4. No navegador, entre em: http://127.0.0.1:8000

ONDE SALVA
Tudo fica no arquivo db/personagens.sqlite3.
Faca copia desse arquivo para ter backup.
Tambem e possivel exportar cada ficha como .json pela interface.

IMPORTANTE
- Esta versao funciona localmente no seu computador e nao exige cadastro.
- O servidor abre somente em 127.0.0.1, nao fica acessivel na internet.
- Para disponibilizar a ficha online para varios jogadores, sera necessario
  configurar hospedagem, login e permissoes antes de expo-la publicamente.
- As regras de bonus/pericias foram deixadas editaveis: o PDF nao especifica
  formula de modificadores ou testes. Nao adivinhamos mecanicas.

ESTRUTURA DA API
GET    /api/personagens           lista de personagens
POST   /api/personagens           cria ficha
GET    /api/personagens/{id}      abre ficha
PUT    /api/personagens/{id}      salva ficha
DELETE /api/personagens/{id}      exclui ficha
GET    /api/saude                status do backend

Se a porta 8000 estiver ocupada, no terminal:
Windows: set LORD_PORT=8001 && py servidor.py
Mac/Linux: LORD_PORT=8001 python3 servidor.py
