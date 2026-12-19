# CREATIVE FOOTBALL: visual novo (Arena 2077 + atletas futuristas)

Esta pasta guarda o **pipeline de arte** do visual novo. Tudo é gerado por script no
Blender, sem modelagem manual, então dá para mudar um número e reconstruir.
A jogabilidade **não muda**: o atleta novo usa os mesmos 19 ossos, as mesmas posições
de junta e as mesmas convenções de rotação do `createHumanoidCria` do
`frontend/index.html`. A animação do jogo funciona nele sem conversão.

![Super chute carregando](previews/01_supercarga_cine.jpg)

## No jogo

O visual futurista já é o padrão do jogo (`frontend/index.html`). Ele troca o
cenário, a luz, o pós-processamento, a bola e os efeitos. **Física, IA, rede e
câmera continuam as mesmas.**

### Elenco: KAITO, YUNA, RYO e MIKA

Os quatro atletas anime-ciborgue (`art/blender/build_anime.py` →
`frontend/assets/visual/anime/`) entram em campo nos dois visuais, o futurista e o
leve. Cada boneco do jogo continua sendo o mesmo `createHumanoidCria`: o
`frontend/visual/elenco.js` pendura o personagem no esqueleto dele e esconde o
corpo de peças. Por isso a animação, a física e a rede não mudam.

- **Escolha:** Vestiário → aba **Atleta**. Os outros três completam o seu time (a
  MIKA no gol, a não ser que ela seja você). O rival entra com os quatro. O
  **Clássico** volta ao boneco antigo, com toda a personalização (rosto, tatuagens
  etc.).
- **Uniforme:** a camisa, o calção, o meião e a chuteira vêm do clube ou do
  vestiário. As linhas de energia acendem na cor do time.
- **Online:** o personagem viaja no `customConfig`. O servidor só repassa o campo
  depois de publicado com o `server/sanitize.js` novo. Antes disso, cada tela
  escolhe um personagem fixo pelo id do jogador.
- **Custo:** cada atleta tem 4 níveis de detalhe. Contorno e sombra saem de quem
  está longe, conforme o preset (`ELENCO_PRESET` no `index.html`).
- **Trailer de abertura** (~17 s, só na primeira abertura da sessão): KAITO no
  super chute, YUNA na roleta, RYO no carrinho e MIKA na ponte, cada um com o nome
  na tela, e depois os quatro com a aura acesa até o título. As jogadas são as do
  `frontend/visual/moves.js`, as mesmas da prévia. Sem o elenco carregado, roda o
  trailer clássico de 12,6 s. `?intro=1` força o trailer, `?intro=0` desliga.

No console: `cfElenco.bonecos()` lista os oito bonecos,
`cfElenco.foto({ personagem: "yuna" })` gera a carta FUT, `cfIntro.tempo()` mostra
o segundo do trailer e `cfIntro.depurar()` mostra a câmera dele.

O atleta de armadura (`build_athlete.py`) continua só na prévia.

| O quê | Como fica |
|---|---|
| Mapa | Arena 2077: gaiola hexagonal, torcida de 14 mil nas cores dos times, telões e placar ao vivo |
| Bola | Bola nova com costuras de energia na cor do último time que chutou |
| Chute | Anel de choque, faíscas e rastro. O chute forte ganha ondulação no gramado e tranco de câmera |
| Drible | Pós-imagens do jogador, rastro no pé, runa no chão na roleta |
| Carrinho | Faíscas e anéis no gramado |
| Super chute | Contorno de energia no jogador, runa, raios, partículas convergindo, impacto e cometa |
| Gol | Gaiola e telões acendem na cor do time, onda de choque, fogos sobre a arquibancada |

Os lances são deduzidos do movimento da bola, então funcionam igual no
single-player e no online, sem mudar o servidor. O super chute só existe no
offline (o servidor não tem super chute).

**Trocar de visual:** *SISTEMA & CONTROLES → VISUAL DO JOGO* (fica salvo no
`localStorage`, chave `fut_cria_visual`), ou pela URL: `?visual=leve` /
`?visual=futurista`. Se a arena não carregar em 60 s, o jogo entra no visual
leve sozinho (quadra de resina neon com skyline, feita para não travar).

**Qualidade:** a tecla `F4` gira os presets do jogo, e o visual acompanha:

| Preset | Pós | Torcida | Pós-imagens | Luzes de impacto |
|---|---|---|---|---|
| Ultra | GTAO + SMAA + bloom | 100% | 6 | 2 |
| Alto | SMAA + bloom | 100% | 5 | 2 |
| Médio | FXAA + bloom | 60% | 3 | 1 |
| Baixo | FXAA + bloom | 40% | 0 | 0 |

**Código:** `frontend/visual/` (módulos de shader e efeitos, usados pelo jogo e pela
prévia). A ponte com o jogo é `frontend/visual/jogo.js`. Os assets ficam em
`frontend/assets/visual/` (arena ~3,9 MB e HDRI 1,6 MB baixados pelo jogo; o atleta,
~5,7 MB, só pela prévia). No console, `cfVisual.api.depurar` mostra o estado interno e
`cfVisual.api.depurar.gol()` dispara o efeito de gol.

## Ver a prévia

```bash
node tools/serve-static.js
# abra http://localhost:5173/preview/
```

| Tecla | O quê |
|---|---|
| `1`–`6` | Chute, passe, elástico, chapéu, roleta, super chute |
| `Espaço` | Super chute |
| `D` | Demo automática (todas as jogadas em sequência) |
| `C` | Câmera: jogo (a fórmula exata do jogo), TV, cinema, livre |
| `T` | Time: Neon, Magma, Volt (tudo recolore: uniforme, gaiola, efeitos, torcida) |
| `Q` | Gráficos: Baixo / Médio / Alto / Ultra |
| `H` | Esconde os painéis |

Parâmetros de URL: `?play=super&cam=cine&q=2`. A qualidade é escolhida sozinha nos
primeiros 4 s, a menos que `q` seja passado.

## Estrutura

```
art/
  blender/
    cf_common.py        caminhos, cena, utilidades
    cf_materials.py     cores dos times e o material de time (máscaras RGBA)
    athlete_body.py     corpo (MPFB2, CC0) ajustado à altura/juntas do rig do jogo
    athlete_gear.py     equipamento: capacete fechado, ombreiras, peitoral, caneleiras, chuteiras
    athlete_texture.py  texturas procedurais (numpy) + bake Cycles: albedo, ORM, normal, emissão, máscara
    build_athlete.py    monta tudo → frontend/assets/visual/athlete/
    build_anime.py      elenco anime (KAITO, YUNA, RYO, MIKA) → frontend/assets/visual/anime/
    anime_*.py          corpo, cabeça, cabelo e rosto do elenco
    build_arena.py      estádio inteiro → frontend/assets/visual/arena/
    cf_studio.py        luz/câmera de estúdio para conferir renders
    cf_check.py         renders de conferência
  fetch_assets.ps1      baixa as texturas CC0 do Poly Haven para art/vendor/
  previews/             quadros capturados da prévia
  vendor/               terceiros baixados (não versionar)
  build/                .blend e texturas mestre (não versionar)
```

## Reconstruir

Requisitos: **Blender 5.2** e a extensão **MPFB2** (instale `art/vendor/mpfb2/*.zip`
em *Preferências → Get Extensions → Install from Disk*).

```powershell
# 1) texturas CC0 (uma vez)
powershell -ExecutionPolicy Bypass -File art/fetch_assets.ps1

# 2) estádio (~10 s)
blender -b --factory-startup -P art/blender/build_arena.py

# 3) atleta (~4 min em 2048; sem --factory-startup porque precisa do MPFB instalado)
$env:CF_TEX_RES = "2048"   # 1024 para testar rápido / versão mobile
blender -b -P art/blender/build_athlete.py

# 4) elenco anime (todos, ou um só com CF_CHAR)
blender -b -P art/blender/build_anime.py
$env:CF_CHAR = "kaito"; blender -b -P art/blender/build_anime.py
```

### Como o time muda de cor

O atleta tem **uma** textura para todos os times. A máscara RGBA diz onde vai cada cor:

| Canal | Corpo | Equipamento |
|---|---|---|
| R | camisa (cor primária) | placas (primária) |
| G | detalhes (secundária) | detalhes (secundária) |
| B | calção | chuteira |
| A | meião | meião |

A emissão (`*_emit`, canal R) é multiplicada pela cor de energia do time. Um time novo
é só uma entrada em `TEAMS` (`frontend/visual/common.js` e `cf_materials.py`), e
isso serve de base para skins e cores personalizadas.

> As máscaras ficam em **PNG** de propósito: o WebP descarta o RGB onde o alfa é 0,
> e isso apagava a cor da camisa.

## Créditos (todos CC0)

- **Corpo base:** [MPFB2](https://static.makehumancommunity.org/mpfb.html). O código é
  GPL-3 e só roda no Blender; os assets gerados (malha, pesos) são CC0.
- **Texturas PBR:** [Poly Haven](https://polyhaven.com): `hexagonal_concrete_paving`,
  `metal_plate_02`, `concrete_panels`, `rubberized_track`.
- **HDRI:** Poly Haven `shanghai_bund` (1k), usado só para reflexo e luz ambiente.
- **Three.js r179** (MIT), via CDN.

## Desempenho medido (Radeon 610M integrada, 1600×900)

| Qualidade | FPS | Notas |
|---|---|---|
| Baixo | ~40–45 | FXAA, sem AO, torcida a 40%, 0,75× resolução |
| Médio | ~24–27 | SMAA, sem AO |
| Alto | ~20–24 | GTAO + SMAA |

Em uma GPU dedicada, Alto/Ultra roda folgado. Para celular, o próximo passo é
texturas de 1024 (`CF_TEX_RES=1024`) e um LOD do atleta.

No jogo (treino, mesma GPU, 1600×900, painel `F3`; o regulador de quadro do jogo
baixa a resolução sozinho quando precisa):

| Visual / preset | FPS | Draw calls |
|---|---|---|
| Leve, Alto | ~60 | ~180 |
| Futurista, Baixo | ~43–46 | ~310 |
| Futurista, Médio | ~45 | ~600 |
| Futurista, Alto | ~48 | — |
| Futurista, Ultra (GTAO) | ~26 | ~1170 |

Online, com dois Chromes abertos na mesma máquina, o Alto ficou em ~30–38 FPS.
