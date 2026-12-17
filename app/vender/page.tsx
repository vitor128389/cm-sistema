"use client";

import { somarDiasUteis } from "@/lib/diasUteis";
import FotoMini from "@/components/FotoMini";
import { Suspense } from "react";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { rotaDoPovoado, gravarRotaDoPovoado } from "@/lib/povoadoRota";
import { useProdutosAoVivo } from "@/lib/produtosAoVivo";
import { RECURSO_PAGAMENTO_NA_ENTREGA, useRecurso } from "@/lib/recursos";
import { formatarMoeda, normalizarBusca } from "@/lib/format";
import { consultarCpf } from "@/lib/consultaCpf";
import ComprovanteImpressao from "@/components/ComprovanteImpressao";
import ComprovanteCupom88mm from "@/components/ComprovanteCupom88mm";
import { useLoja } from "@/contexts/LojaContext";
import { carregarProdutosComEstoque, ajustarEstoqueLoja } from "@/lib/produtos";
import { definirTamanhoPagina, ajustarEscalaImpressaoA4, aguardarFotosDaImpressao } from "@/lib/imprimir";
import { registrarAuditoria, apenasCamposAlterados } from "@/lib/auditoria";
import type {
  ProdutoComVariantes,
  TecidoCor,
  ItemCarrinho,
  FormaPagamento,
  TipoEntregaItem,
  LojaCompleta,
  FormaRecebimento,
} from "@/types";

const TECIDOS = ["Suede", "Linho", "Veludo"];

// A partir dessa data, só cadastros de cliente feitos DEPOIS disso entram
// nas sugestões de cidade/povoado ao digitar o endereço — reinicia a
// lista de sugestões (pedido do Vitor), sem apagar nenhum cliente antigo.
const DATA_CORTE_SUGESTOES_ENDERECO = "2026-09-14T00:00:00Z";

// A consulta de CPF pode devolver a data de nascimento em formatos
// diferentes dependendo da fonte (DD/MM/AAAA, ISO com hora, etc.) — o
// banco só aceita AAAA-MM-DD. Normaliza aqui antes de guardar, pra nunca
// mandar uma data que o Postgres rejeita.
function normalizarDataParaIso(data: string): string | null {
  const texto = data.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(texto)) return texto.slice(0, 10); // já é ISO (corta hora, se tiver)
  const partesBr = texto.match(/^(\d{2})\/(\d{2})\/(\d{4})$/); // DD/MM/AAAA
  if (partesBr) return `${partesBr[3]}-${partesBr[2]}-${partesBr[1]}`;
  return null; // formato desconhecido — melhor não salvar do que salvar errado
}

// Ordem fixa pra sempre mostrar Suede, depois Linho, depois Veludo — outros
// tecidos (Napa, Atoalhado, etc.) ficam depois, na ordem que vierem.
// categoria "Sofás" (com ou sem acento): sempre mostra tecido e cor, mesmo sem variantes cadastradas
function ehCategoriaSofa(categoria?: string | null): boolean {
  return (categoria || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase() === "sofas";
}

function ordemTecido(nome: string): number {
  const ordem: Record<string, number> = { Suede: 0, Linho: 1, Veludo: 2 };
  return ordem[nome] ?? 99;
}
const MODELOS = ["Capitonê", "Quadrado", "Vertical", "V", "3D"];
const PRODUTOS_COM_MODELO = ["POLTRONA BENNY", "NAMORADEIRA BENNY"];

function VenderPageConteudo() {
  const [passo, setPasso] = useState<1 | 2 | 3 | 4>(1);
  const { lojaAtual } = useLoja();
  const [todasLojas, setTodasLojas] = useState<{ id: string; nome: string }[]>([]);
  const ehItabaiana = (todasLojas.find((l) => l.id === lojaAtual)?.nome || "").toLowerCase().includes("itabaiana");
  const [cidadesConhecidas, setCidadesConhecidas] = useState<string[]>([]);
  const [povoadosConhecidos, setPovoadosConhecidos] = useState<string[]>([]);

  // ---------- Cliente ----------
  const [nome, setNome] = useState("");
  const [cpf, setCpf] = useState("");
  const [semCpf, setSemCpf] = useState(false);
  const [celulares, setCelulares] = useState<{ numero: string; responsavel: string }[]>([
    { numero: "", responsavel: "" },
  ]);
  const [endereco, setEndereco] = useState("");
  const [bairro, setBairro] = useState("");
  const [numero, setNumero] = useState("");
  const [semNumero, setSemNumero] = useState(false);
  const [complemento, setComplemento] = useState("");
  const [cidade, setCidade] = useState("");
  const [rotasDisponiveis, setRotasDisponiveis] = useState<
    { id: string; nome: string; cidade: string; cor: string }[]
  >([]);
  const [rotaSelecionadaId, setRotaSelecionadaId] = useState("");
  const [rotaSugeridaAplicada, setRotaSugeridaAplicada] = useState(false);
  // de onde veio a rota atualmente selecionada — povoado é mais específico
  // que cidade, então pode substituir uma sugestão por cidade, mas nunca
  // uma escolha manual do vendedor
  const [origemRotaSugerida, setOrigemRotaSugerida] = useState<"cidade" | "povoado" | null>(null);
  const [povoado, setPovoado] = useState("");
  const [cpfInfo, setCpfInfo] = useState("");
  const [dataNascimentoCliente, setDataNascimentoCliente] = useState<string | null>(null);
  const [cpfInfoCor, setCpfInfoCor] = useState("text-madeira-500");
  const [clienteIdExistente, setClienteIdExistente] = useState<string | null>(null);
  const [erroPasso1, setErroPasso1] = useState("");
  const [sugestoesNome, setSugestoesNome] = useState<
    {
      id: string;
      nome: string;
      cpf: string | null;
      endereco: string | null;
      numero: string | null;
      sem_numero: boolean | null;
      complemento: string | null;
      cidade: string | null;
      povoado?: string | null;
      bairro?: string | null;
      cliente_celulares: { celular: string; nome_responsavel: string | null }[];
    }[]
  >([]);
  const [mostrarSugestoesNome, setMostrarSugestoesNome] = useState(false);

  // ---------- Produtos / carrinho ----------
  const [produtos, setProdutos] = useState<ProdutoComVariantes[]>([]);
  const [nomesCategoriasConfig, setNomesCategoriasConfig] = useState<string[]>([]);
  const [tecidosCores, setTecidosCores] = useState<TecidoCor[]>([]);
  const [carrinho, setCarrinho] = useState<ItemCarrinho[]>([]);

  const [buscaProduto, setBuscaProduto] = useState("");
  const [dropdownAberto, setDropdownAberto] = useState(false);
  const [categoriaAberta, setCategoriaAberta] = useState<string | null>(null);
  const [produtoSelecionado, setProdutoSelecionado] = useState<ProdutoComVariantes | null>(null);
  const [origemDepositoAtiva, setOrigemDepositoAtiva] = useState(false);
  const [depositoLojaId, setDepositoLojaId] = useState<string | null>(null);
  const [lojaBuscaProdutos, setLojaBuscaProdutos] = useState<string | null>(null); // loja de onde vem o estoque exibido na busca — padrão: loja atual
  const [carregandoEstoqueOutraLoja, setCarregandoEstoqueOutraLoja] = useState(false);
  const searchParams = useSearchParams();
  const [tecidoSel, setTecidoSel] = useState("Suede");
  const [pecaSel, setPecaSel] = useState<"" | "2" | "3" | "conjunto">("");
  const [espessuraSel, setEspessuraSel] = useState("5cm");
  const [corSel, setCorSel] = useState("");
  const [corManual, setCorManual] = useState("");
  const [bracosAlmofada, setBracosAlmofada] = useState(false);
  const [corSimplesSel, setCorSimplesSel] = useState("");
  const [corSimplesManual, setCorSimplesManual] = useState("");
  const [modeloSel, setModeloSel] = useState("");
  const [tipoEntrega, setTipoEntrega] = useState<TipoEntregaItem>("pronta");
  const [clienteRetira, setClienteRetira] = useState(false); // usado quando formaRecebimento === "misto", por item
  const [qtdRetiradaItem, setQtdRetiradaItem] = useState(0);
  const [qtdEntregaItem, setQtdEntregaItem] = useState(0);
  const [dividirRecebimentoItem, setDividirRecebimentoItem] = useState(false);
  const [quantidade, setQuantidade] = useState(1);

  useEffect(() => {
    if (dividirRecebimentoItem) return;
    if (qtdEntregaItem > 0) {
      setQtdEntregaItem(quantidade);
      setQtdRetiradaItem(0);
    } else {
      setQtdRetiradaItem(quantidade);
      setQtdEntregaItem(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quantidade]);
  const [valorUnitario, setValorUnitario] = useState(0);
  const [observacaoItem, setObservacaoItem] = useState("");
  const [descontoItem, setDescontoItem] = useState("");
  // Promoção dos estofados (configurada em Administração > Promoção): vale
  // pras 3 lojas e aplica o desconto automático no item. Se a pessoa mexer
  // no desconto na mão (ou estiver editando um item do carrinho), a
  // promoção para de sobrescrever.
  const [promo, setPromo] = useState<{ ativo: boolean; percentual: number; nome: string; categorias: string[] } | null>(null);
  const descontoManualRef = useRef(false);
  const [motivoDescontoItem, setMotivoDescontoItem] = useState("");
  const [descontoVendaGeral, setDescontoVendaGeral] = useState("");
  const [motivoDescontoVendaGeral, setMotivoDescontoVendaGeral] = useState("");
  const [custoAdicional, setCustoAdicional] = useState("");
  const [descricaoCustoAdicional, setDescricaoCustoAdicional] = useState("");

  // ---------- Pagamento ----------
  interface PagamentoParte {
    forma: FormaPagamento | "Na entrega" | "";
    parcelas: number;
    valor: number; // valor que o cliente REALMENTE vai pagar nessa forma (já com acréscimo se for parcelado)
  }
  const [pagamentos, setPagamentos] = useState<PagamentoParte[]>([
    { forma: "", parcelas: 1, valor: 0 },
  ]);
  const PAGAMENTO_NA_ENTREGA = useRecurso(RECURSO_PAGAMENTO_NA_ENTREGA); // ligado/desligado em Administração > Recursos
  const [turnoAtual, setTurnoAtual] = useState<{ id: string } | null>(null);
  const [lojaInfo, setLojaInfo] = useState<LojaCompleta | null>(null);

  const [salvando, setSalvando] = useState(false);
  const [prazoEntregaMaximo, setPrazoEntregaMaximo] = useState("");
  const [prazoDiasUteis, setPrazoDiasUteis] = useState<number | null>(null);
  const [formaRecebimento, setFormaRecebimento] = useState<FormaRecebimento>("retirada");
  // "Retirada na fábrica" existe só na loja de Itabaiana; as duas retiradas não pedem endereço
  const ehRetiradaSemEndereco = formaRecebimento === "retirada" || formaRecebimento === "retirada_fabrica";
  const [vendaSemCliente, setVendaSemCliente] = useState(false);
  const [formatoImpressao, setFormatoImpressao] = useState<"a4" | "cupom88">("a4");
  const [vendaConcluida, setVendaConcluida] = useState<{
    total: number;
    forma: string;
    numeroPedido: number;
    pagamentos: PagamentoParte[];
    rotaNome: string | null;
    rotaCor: string | null;
    descontoGeral: number;
    motivoDescontoGeral: string | null;
    custoAdicional: number;
    descricaoCustoAdicional: string | null;
    formaRecebimento: FormaRecebimento;
  } | null>(
    null
  );

  // se trocar de loja com "Retirada na fábrica" marcada, volta pra retirada normal (só Itabaiana tem)
  useEffect(() => {
    if (!ehItabaiana && formaRecebimento === "retirada_fabrica") setFormaRecebimento("retirada");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ehItabaiana]);

  useEffect(() => {
    carregarNomesCategorias();
    carregarCores();
    carregarTurnoAberto();
    carregarRotas();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lojaAtual]);

  // Deixa "loja atual" como padrão sempre que a loja ativa mudar (menos
  // quando está no meio de um redirecionamento vindo do Depósito, que
  // define isso sozinho logo abaixo).
  useEffect(() => {
    if (!searchParams.get("deposito")) {
      setLojaBuscaProdutos(lojaAtual);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lojaAtual]);

  useEffect(() => {
    carregarProdutos();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lojaBuscaProdutos]);

  // sugere a rota automaticamente quando a cidade digitada bate com
  // alguma rota cadastrada — só sugere, nunca força; se o vendedor já
  // tiver escolhido uma rota na mão, não mexe mais nela.
  useEffect(() => {
    if ((rotaSelecionadaId && origemRotaSugerida !== "cidade") || rotaSugeridaAplicada || !cidade.trim()) return;
    const encontrada = rotasDisponiveis.find(
      (r) => r.cidade.trim().toLowerCase() === cidade.trim().toLowerCase()
    );
    if (encontrada) {
      setRotaSelecionadaId(encontrada.id);
      setRotaSugeridaAplicada(true);
      setOrigemRotaSugerida("cidade");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cidade, rotasDisponiveis]);

  // povoado é mais específico que cidade — se algum povoado já foi
  // vendido antes com uma rota escolhida na mão, usa essa mesma rota da
  // próxima vez (aprende sozinho, sem precisar cadastrar o povoado em
  // Administração). Só sobrescreve uma sugestão por cidade, nunca uma
  // escolha manual do vendedor.
  useEffect(() => {
    if (!povoado.trim() || povoado.trim().length < 3 || !lojaAtual) return;
    if (rotaSelecionadaId && origemRotaSugerida !== "cidade" && origemRotaSugerida !== "povoado") return;
    const termo = povoado.trim();
    const timer = setTimeout(async () => {
      const fixa = await rotaDoPovoado(lojaAtual, termo);
      if (fixa && rotasDisponiveis.some((r) => r.id === fixa)) {
        setRotaSelecionadaId(fixa);
        setRotaSugeridaAplicada(true);
        setOrigemRotaSugerida("povoado");
        return;
      }
      const { data } = await supabase
        .from("vendas")
        .select("rota_id, clientes!inner(povoado)")
        .eq("loja_id", lojaAtual)
        .not("rota_id", "is", null)
        .ilike("clientes.povoado", termo)
        .order("criado_em", { ascending: false })
        .limit(1);
      const encontrada = data?.[0];
      if (encontrada?.rota_id) {
        const aindaExiste = rotasDisponiveis.find((r) => r.id === encontrada.rota_id);
        if (aindaExiste) {
          setRotaSelecionadaId(aindaExiste.id);
          setRotaSugeridaAplicada(true);
          setOrigemRotaSugerida("povoado");
        }
      }
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [povoado, lojaAtual, rotasDisponiveis]);

  useEffect(() => {
    async function carregarTodasLojas() {
      const { data } = await supabase.from("lojas").select("id, nome").eq("ativo", true).eq("eh_deposito", false).order("nome");
      setTodasLojas(data || []);
    }
    carregarTodasLojas();
  }, []);

  // Cidades e povoados que essa loja já usou em clientes cadastrados —
  // sugestão automática nos campos de endereço, sempre só com o que essa
  // loja específica já digitou antes (não mistura com outras lojas).
  useEffect(() => {
    async function carregarCidadesEPovoados() {
      if (!lojaAtual) return;
      const { data } = await supabase
        .from("clientes")
        .select("cidade, povoado")
        .eq("loja_id", lojaAtual)
        .gte("criado_em", DATA_CORTE_SUGESTOES_ENDERECO); // só cadastros feitos a partir de agora
      const cidades = new Set<string>();
      const povoados = new Set<string>();
      (data || []).forEach((c) => {
        if (c.cidade?.trim()) cidades.add(c.cidade.trim());
        if (c.povoado?.trim()) povoados.add(c.povoado.trim());
      });
      setCidadesConhecidas(Array.from(cidades).sort());
      setPovoadosConhecidos(Array.from(povoados).sort());
    }
    carregarCidadesEPovoados();
  }, [lojaAtual]);

  // Sempre carrega o id da loja "Depósito" (pra poder oferecer como opção
  // de origem de estoque no seletor, mesmo sem vir pelo botão da tela de
  // Depósito). Se veio com ?deposito=X na URL, já entra com esse produto
  // selecionado direto.
  useEffect(() => {
    async function carregarDoDeposito() {
      const { data: loja } = await supabase.from("lojas").select("id").eq("eh_deposito", true).maybeSingle();
      if (!loja) return;
      setDepositoLojaId(loja.id);

      const produtoId = searchParams.get("deposito");
      if (!produtoId) return;
      const produtosDeposito = await carregarProdutosComEstoque(supabase, loja.id);
      const produto = produtosDeposito.find((p) => p.id === produtoId);
      if (!produto) {
        alert("Esse produto não foi encontrado no Depósito.");
        return;
      }
      selecionarProduto(produto);
      setOrigemDepositoAtiva(true);
      setLojaBuscaProdutos(loja.id);
      const varianteId = searchParams.get("variante");
      if (varianteId) {
        const variante = produto.produto_variantes.find((v) => v.id === varianteId);
        if (variante) {
          if (produto.tipo_precificacao === "espessura") {
            setEspessuraSel(variante.nome_variante);
          } else if (produto.tipo_precificacao === "tecido") {
            setTecidoSel(variante.nome_variante);
          }
          atualizarValorPelaVariante(produto, variante.nome_variante);
        }
      }
    }
    carregarDoDeposito();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Troca de qual loja vem o estoque mostrado na busca de produtos — épra
  // ser escolhido ANTES de procurar o produto, mas também atualiza o
  // produto já selecionado (se tiver) pros números da loja nova.
  // evita que uma carga antiga (de outra loja) chegue depois e sobrescreva o estoque da loja escolhida agora
  const cargaProdutosId = useRef(0);

  async function trocarLojaBusca(novaLojaId: string) {
    setCarregandoEstoqueOutraLoja(true);
    const minhaCarga = ++cargaProdutosId.current;
    try {
      setLojaBuscaProdutos(novaLojaId);
      setOrigemDepositoAtiva(novaLojaId === depositoLojaId);
      if (produtoSelecionado) {
        const produtosDaLoja = await carregarProdutosComEstoque(supabase, novaLojaId);
        if (minhaCarga !== cargaProdutosId.current) return;
        const produtoAtualizado = produtosDaLoja.find((p) => p.id === produtoSelecionado.id);
        if (produtoAtualizado) {
          setProdutoSelecionado(produtoAtualizado);
          const nomeVarianteAtual =
            produtoAtualizado.tipo_precificacao === "espessura"
              ? espessuraSel
              : produtoAtualizado.tipo_precificacao === "tecido"
              ? tecidoSel
              : null;
          if (nomeVarianteAtual) {
            atualizarValorPelaVariante(produtoAtualizado, nomeVarianteAtual);
          }
        }
      }
    } finally {
      setCarregandoEstoqueOutraLoja(false);
    }
  }

  const buscaProdutoRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function aoClicarFora(e: MouseEvent) {
      if (buscaProdutoRef.current && !buscaProdutoRef.current.contains(e.target as Node)) {
        setDropdownAberto(false);
      }
    }
    document.addEventListener("mousedown", aoClicarFora);
    return () => document.removeEventListener("mousedown", aoClicarFora);
  }, []);

  async function carregarProdutos() {
    const lojaParaBuscar = lojaBuscaProdutos || lojaAtual;
    if (!lojaParaBuscar) return;
    const minhaCarga = ++cargaProdutosId.current;
    const data = await carregarProdutosComEstoque(supabase, lojaParaBuscar);
    if (minhaCarga !== cargaProdutosId.current) return; // chegou uma carga mais nova: descarta esta
    const normalizado = data.map((p) => ({
      ...p,
      tipo_precificacao: (p.tipo_precificacao || "simples").trim() as ProdutoComVariantes["tipo_precificacao"],
    }));
    setProdutos(normalizado);
    // mantém o produto que está aberto na venda com os dados mais novos (novas cores/espessuras/estoque),
    // sem mexer em nada do que já foi preenchido
    setProdutoSelecionado((atual) => {
      if (!atual) return atual;
      const novo = normalizado.find((p) => p.id === atual.id);
      // só troca se de fato mudou (evita refazer cálculos à toa)
      return novo && JSON.stringify(novo) !== JSON.stringify(atual) ? novo : atual;
    });
  }

  // produto novo/alterado/estoque mudou em outra aba: atualiza a lista sozinho, sem F5 e sem perder a venda
  useProdutosAoVivo(() => carregarProdutos());

  // Categorias cadastradas mas ainda sem nenhum produto (recém-criadas)
  // também precisam aparecer no filtro, não só quando o primeiro produto
  // for salvo nelas.
  async function carregarNomesCategorias() {
    const { data } = await supabase.from("categorias_config").select("nome");
    setNomesCategoriasConfig((data || []).map((c) => c.nome.trim()));
  }

  async function carregarCores() {
    const { data } = await supabase.from("tecidos_cores").select("*").order("codigo");
    if (data) setTecidosCores(data as TecidoCor[]);
  }

  async function carregarRotas() {
    if (!lojaAtual) {
      setRotasDisponiveis([]);
      return;
    }
    const { data } = await supabase
      .from("rotas_entrega")
      .select("id, nome, cidade, cor")
      .eq("loja_id", lojaAtual)
      .eq("ativo", true)
      .order("nome");
    setRotasDisponiveis(data || []);
  }

  async function carregarTurnoAberto() {
    if (!lojaAtual) {
      setTurnoAtual(null);
      return;
    }
    const { data } = await supabase
      .from("turnos_caixa")
      .select("id")
      .eq("status", "aberto")
      .eq("loja_id", lojaAtual)
      .order("aberto_em", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    setTurnoAtual(data);
  }

  /* ---------------- CPF ---------------- */
  function apenasNumeros(v: string) {
    return v.replace(/\D/g, "");
  }

  async function aoMudarCpf(v: string) {
    const digitos = apenasNumeros(v).slice(0, 11);
    let formatado = digitos;
    if (digitos.length > 9) formatado = `${digitos.slice(0, 3)}.${digitos.slice(3, 6)}.${digitos.slice(6, 9)}-${digitos.slice(9)}`;
    else if (digitos.length > 6) formatado = `${digitos.slice(0, 3)}.${digitos.slice(3, 6)}.${digitos.slice(6)}`;
    else if (digitos.length > 3) formatado = `${digitos.slice(0, 3)}.${digitos.slice(3)}`;
    setCpf(formatado);

    if (digitos.length !== 11) {
      setCpfInfo("");
      setClienteIdExistente(null);
      return;
    }
    setCpfInfo("Consultando...");
    setCpfInfoCor("text-madeira-500");

    const { data: clienteExistente } = await supabase
      .from("clientes")
      .select("*, cliente_celulares(celular, nome_responsavel)")
      .eq("cpf", digitos)
      .eq("loja_id", lojaAtual)
      .maybeSingle();

    if (clienteExistente) {
      preencherCliente(clienteExistente);
      setCpfInfo(`Cliente já cadastrado: ${clienteExistente.nome}`);
      setCpfInfoCor("text-green-700");
      setDataNascimentoCliente((clienteExistente as { data_nascimento?: string | null }).data_nascimento || null);
      return;
    }

    setClienteIdExistente(null);
    setDataNascimentoCliente(null);
    const resultado = await consultarCpf(digitos);
    if (resultado.encontrado && resultado.nome) {
      setNome(resultado.nome);
      setCpfInfo(`Nome encontrado: ${resultado.nome} (cliente novo)`);
      setCpfInfoCor("text-green-700");
      setDataNascimentoCliente(resultado.dataNascimento ? normalizarDataParaIso(resultado.dataNascimento) : null);
    } else if (resultado.erro) {
      // A consulta automática falhou de verdade (serviço fora do ar,
      // créditos esgotados, etc.) — diferente de "CPF não encontrado".
      // Não esconde isso, senão parece que o CPF simplesmente não existe.
      setCpfInfo("Não foi possível consultar o nome automaticamente. Digite o nome manualmente.");
      setCpfInfoCor("text-red-700");
    } else {
      setCpfInfo("CPF não encontrado — será cadastrado um cliente novo.");
      setCpfInfoCor("text-madeira-500");
    }
  }

  function preencherCliente(c: {
    id: string;
    nome: string;
    cpf: string | null;
    endereco: string | null;
    numero: string | null;
    sem_numero: boolean | null;
    complemento: string | null;
    cidade?: string | null;
    povoado?: string | null;
    bairro?: string | null;
    cliente_celulares?: { celular: string; nome_responsavel: string | null }[];
  }) {
    setClienteIdExistente(c.id);
    setNome(c.nome || "");
    setCpf(c.cpf ? formatarCpfExibicao(c.cpf) : "");
    setSemCpf(!c.cpf);
    setEndereco(c.endereco || "");
    setBairro(c.bairro || "");
    setNumero(c.numero || "");
    setSemNumero(c.sem_numero || false);
    setComplemento(c.complemento || "");
    setCidade(c.cidade || "");
    setPovoado(c.povoado || "");
    const cels = (c.cliente_celulares || []).map((cc) => ({
      numero: cc.celular,
      responsavel: cc.nome_responsavel || "",
    }));
    setCelulares(cels.length ? cels : [{ numero: "", responsavel: "" }]);
  }

  function formatarCpfExibicao(digitos: string) {
    if (digitos.length !== 11) return digitos;
    return `${digitos.slice(0, 3)}.${digitos.slice(3, 6)}.${digitos.slice(6, 9)}-${digitos.slice(9)}`;
  }

  /* ---------------- Busca de cliente pelo nome (autocomplete) ---------------- */
  async function aoMudarNome(v: string) {
    setNome(v);
    setClienteIdExistente(null);
    if (v.trim().length < 2 || !lojaAtual) {
      setSugestoesNome([]);
      setMostrarSugestoesNome(false);
      return;
    }
    const { data } = await supabase
      .from("clientes")
      .select("id, nome, cpf, endereco, numero, sem_numero, complemento, cidade, povoado, bairro, cliente_celulares(celular, nome_responsavel)")
      .eq("loja_id", lojaAtual)
      .ilike("nome", `%${v.trim()}%`)
      .limit(6);
    setSugestoesNome((data as typeof sugestoesNome) || []);
    setMostrarSugestoesNome(true);
  }

  function selecionarSugestaoNome(c: (typeof sugestoesNome)[number]) {
    preencherCliente(c);
    setMostrarSugestoesNome(false);
    setSugestoesNome([]);
    setCpfInfo(`Cliente já cadastrado: ${c.nome}`);
    setCpfInfoCor("text-green-700");
  }

  function formatarCelularInput(v: string) {
    const n = apenasNumeros(v).slice(0, 11);
    let out = "";
    if (n.length > 0) out = "(" + n.substring(0, 2);
    if (n.length >= 2) out += ") ";
    if (n.length > 2) out += n.substring(2, 3);
    if (n.length > 3) out += " " + n.substring(3, 7);
    if (n.length > 7) out += "-" + n.substring(7, 11);
    return out;
  }

  function atualizarCelular(idx: number, valor: string) {
    const novos = [...celulares];
    novos[idx] = { ...novos[idx], numero: formatarCelularInput(valor) };
    setCelulares(novos);
  }

  function atualizarResponsavelCelular(idx: number, valor: string) {
    const novos = [...celulares];
    novos[idx] = { ...novos[idx], responsavel: valor };
    setCelulares(novos);
  }

  /* ---------------- Passo 1 -> 2 ---------------- */
  function validarPasso1(): string {
    if (!nome.trim()) return "Preencha o nome do cliente.";
    if (!semCpf && apenasNumeros(cpf).length !== 11) {
      return "O CPF precisa ter os 11 números completos (ou marque \"Sem CPF\").";
    }
    const celularesPreenchidos = celulares.filter((c) => c.numero.trim());
    if (celularesPreenchidos.length === 0) return "Preencha pelo menos um número de celular.";
    for (const c of celularesPreenchidos) {
      if (apenasNumeros(c.numero).length !== 11) return "Cada celular precisa ter os 11 números completos.";
    }
    if (!ehRetiradaSemEndereco) {
      if (!endereco.trim()) return "Preencha o endereço (ou selecione Retirada na loja).";
      if (!semNumero && !numero.trim()) return "Preencha o número da casa (ou marque Sem número).";
    }
    return "";
  }

  /* ---------------- Salva/atualiza o cadastro do cliente ----------------
     Reaproveitada tanto ao avançar do Cliente pra Produtos (pra não perder
     os dados digitados se a venda for interrompida) quanto ao finalizar a
     venda (aí só atualiza de novo, sem duplicar, porque clienteIdExistente
     já vai estar preenchido). */
  async function salvarOuAtualizarCliente(): Promise<string | null> {
    if (vendaSemCliente) return null;

    const celularesPreenchidos = celulares.filter((c) => c.numero.trim());
    const dadosCliente = {
      nome,
      cpf: semCpf ? null : apenasNumeros(cpf),
      telefone: celularesPreenchidos[0]?.numero || null,
      endereco,
      numero: semNumero ? "S/N" : numero,
      sem_numero: semNumero,
      complemento: complemento || null,
      cidade: cidade || null,
      povoado: povoado || null,
      bairro: bairro || null,
    };
    // só entra no insert/update quando a gente realmente tem uma data (não
    // sobrescreve com null uma data que o cliente já tinha salva de antes)
    const dadosComNascimento = dataNascimentoCliente
      ? { ...dadosCliente, data_nascimento: dataNascimentoCliente }
      : dadosCliente;

    let clienteId = clienteIdExistente;

    if (!clienteId) {
      const { data: novoCliente, error: erroCliente } = await supabase
        .from("clientes")
        .insert({ ...dadosComNascimento, loja_id: lojaAtual })
        .select("id")
        .single();
      if (erroCliente) throw erroCliente;
      clienteId = novoCliente.id;

      if (celularesPreenchidos.length > 0) {
        await supabase.from("cliente_celulares").insert(
          celularesPreenchidos.map((c) => ({
            cliente_id: clienteId,
            celular: c.numero,
            nome_responsavel: c.responsavel.trim() || null,
          }))
        );
      }

      registrarAuditoria({
        lojaId: lojaAtual,
        categoria: "Clientes",
        acao: "criacao",
        registroTipo: "cliente",
        registroId: clienteId as string,
        registroNome: nome,
        descricao: `Cliente "${nome}" cadastrado`,
        dadosDepois: dadosCliente,
      });
    } else {
      // cliente já existia (ou já tinha sido salvo agora há pouco, ao
      // avançar de tela) — atualiza o cadastro com os dados mais recentes
      const { data: clienteAntes } = await supabase.from("clientes").select("*").eq("id", clienteId).maybeSingle();
      const { error: erroAtualizar } = await supabase.from("clientes").update(dadosComNascimento).eq("id", clienteId);
      if (erroAtualizar) throw erroAtualizar;

      // ressincroniza os celulares (evita duplicar, sempre reflete o que está na tela)
      await supabase.from("cliente_celulares").delete().eq("cliente_id", clienteId);
      if (celularesPreenchidos.length > 0) {
        await supabase.from("cliente_celulares").insert(
          celularesPreenchidos.map((c) => ({
            cliente_id: clienteId,
            celular: c.numero,
            nome_responsavel: c.responsavel.trim() || null,
          }))
        );
      }

      if (clienteAntes) {
        const diferenca = apenasCamposAlterados(clienteAntes, dadosCliente);
        if (diferenca) {
          registrarAuditoria({
            lojaId: lojaAtual,
            categoria: "Clientes",
            acao: "alteracao",
            registroTipo: "cliente",
            registroId: clienteId as string,
            registroNome: nome,
            descricao: `Cliente "${nome}" atualizado`,
            dadosAntes: diferenca.antes,
            dadosDepois: diferenca.depois,
          });
        }
      }
    }

    setClienteIdExistente(clienteId);

    // deixa a cidade/povoado dessa venda já disponível como sugestão pro
    // próximo cliente, sem precisar recarregar a página
    if (cidade.trim()) {
      setCidadesConhecidas((atual) => (atual.includes(cidade.trim()) ? atual : [...atual, cidade.trim()].sort()));
    }
    if (povoado.trim()) {
      setPovoadosConhecidos((atual) =>
        atual.includes(povoado.trim()) ? atual : [...atual, povoado.trim()].sort()
      );
    }

    return clienteId;
  }

  function irParaProdutos() {
    if (vendaSemCliente) {
      setErroPasso1("");
      setPasso(2);
      return;
    }
    const erro = validarPasso1();
    if (erro) {
      setErroPasso1(erro);
      return;
    }
    setErroPasso1("");
    setPasso(2);
    // já salva o cliente nesse momento — se a venda for interrompida
    // depois, o cadastro não se perde.
    salvarOuAtualizarCliente().catch((e) => {
      console.error("Erro ao salvar cliente ao avançar de tela:", e);
    });
  }

  /* ---------------- Produtos: seleção ---------------- */
  const categorias = Array.from(
    new Set([...produtos.map((p) => p.categoria), ...nomesCategoriasConfig])
  );
  const todasAsCores = tecidosCores.filter((c) => c.disponivel);

  function ehConjuntoSofa(): boolean {
    return produtoSelecionado?.tipo_precificacao === "tecido_peca";
  }

  // A lista de tecidos vem das variantes reais do produto (não é mais fixa
  // em Suede/Linho/Veludo) — assim tecidos novos como Napa ou Atoalhado,
  // cadastrados só nesse produto, também aparecem pra escolher na venda.
  function tecidosDisponiveis(): string[] {
    if (!produtoSelecionado) return TECIDOS;
    if (produtoSelecionado.tipo_precificacao === "tecido_peca") {
      const nomes = new Set(
        produtoSelecionado.produto_variantes.map((v) => v.nome_variante.split(" — ")[0])
      );
      return nomes.size > 0
        ? Array.from(nomes).sort((a, b) => ordemTecido(a) - ordemTecido(b))
        : TECIDOS;
    }
    if (produtoSelecionado.produto_variantes.length > 0) {
      // tira o sufixo de "— Com/Sem Braços" quando tiver (produtos com
      // braços de almofada) — senão a lista de tecido mostraria "Suede —
      // Sem Braços" como se fosse um tecido separado
      const nomes = new Set(
        produtoSelecionado.produto_variantes.map((v) => v.nome_variante.replace(/ — (Com|Sem) Braços$/, ""))
      );
      return Array.from(nomes).sort((a, b) => ordemTecido(a) - ordemTecido(b));
    }
    return TECIDOS;
  }

  function nomeVarianteConjunto(peca: "2" | "3", bracosOverride?: boolean, tecidoOverride?: string): string {
    return `${tecidoOverride ?? tecidoSel} — ${peca} Lugares${sufixoBracos(bracosOverride)}`;
  }

  function estoquePecaConjunto(peca: "2" | "3", bracosOverride?: boolean): number {
    if (!produtoSelecionado) return 0;
    const v = produtoSelecionado.produto_variantes.find(
      (vv) => vv.nome_variante === nomeVarianteConjunto(peca, bracosOverride)
    );
    return v?.estoque || 0;
  }

  function precoPecaConjunto(peca: "2" | "3", bracosOverride?: boolean, tecidoOverride?: string): number {
    if (!produtoSelecionado) return 0;
    const v = produtoSelecionado.produto_variantes.find(
      (vv) => vv.nome_variante === nomeVarianteConjunto(peca, bracosOverride, tecidoOverride)
    );
    return v?.preco_avista || 0;
  }

  // tecidoOverride: usado no mesmo clique que troca o tecido — o estado
  // tecidoSel ainda não atualizou, então sem isso o preço saía do tecido anterior.
  function atualizarValorConjunto(peca: "" | "2" | "3" | "conjunto", bracosOverride?: boolean, tecidoOverride?: string) {
    if (peca === "2" || peca === "3") {
      setValorUnitario(Math.round(precoPecaConjunto(peca, bracosOverride, tecidoOverride) * 1.1 * 100) / 100);
    } else if (peca === "conjunto") {
      setValorUnitario(
        Math.round(
          (precoPecaConjunto("2", bracosOverride, tecidoOverride) + precoPecaConjunto("3", bracosOverride, tecidoOverride)) *
            1.1 *
            100
        ) / 100
      );
    } else {
      setValorUnitario(0);
    }
  }

  function atualizarValorPelaVariante(
    p: ProdutoComVariantes,
    nomeVariante: string
  ) {
    const variante = p.produto_variantes.find((v) => v.nome_variante === nomeVariante);
    if (variante) setValorUnitario(Math.round(variante.preco_avista * 1.1 * 100) / 100);
  }

  function selecionarProduto(p: ProdutoComVariantes) {
    descontoManualRef.current = false;
    setProdutoSelecionado(p);
    setBuscaProduto(p.nome);
    setDropdownAberto(false);
    setTipoEntrega("pronta");
    setCorSel("");
    setCorManual("");
    setCorSimplesSel("");
    setCorSimplesManual("");
    setModeloSel("");
    setObservacaoItem("");
    setDescontoItem("");
    setMotivoDescontoItem("");
    setDividirRecebimentoItem(false);
    setPecaSel("");
    setBracosAlmofada(false);
    setQtdRetiradaItem(formaRecebimento === "entrega" ? 0 : 1);
    setQtdEntregaItem(formaRecebimento === "entrega" ? 1 : 0);

    if (p.tipo_precificacao === "espessura") {
      const primeira = p.produto_variantes[0]?.nome_variante || "5cm";
      setEspessuraSel(primeira);
      atualizarValorPelaVariante(p, primeira);
    } else if (p.tipo_precificacao === "tecido_peca") {
      // sofá com peças de 2 e 3 lugares: precisa escolher tecido E peça antes
      // de ter um preço/estoque válido — começa zerado até o vendedor decidir.
      setTecidoSel("Suede");
      setValorUnitario(0);
    } else if (p.tipo_precificacao === "tecido") {
      // sempre começa em Suede quando o produto tiver essa opção — só cai
      // pra primeira variante cadastrada se não tiver Suede mesmo. Nos
      // produtos com braços de almofada, o nome do tecido não tem mais o
      // sufixo direto (agora é "Suede — Sem Braços"), então tira isso pra
      // achar o tecido puro primeiro.
      const nomesTecido = Array.from(
        new Set(p.produto_variantes.map((v) => v.nome_variante.replace(/ — (Com|Sem) Braços$/, "")))
      );
      const primeira = nomesTecido.includes("Suede") ? "Suede" : nomesTecido[0] || "Suede";
      setTecidoSel(primeira);
      const temBracos = PRODUTOS_COM_BRACOS_ALMOFADA.includes(p.nome);
      atualizarValorPelaVariante(p, temBracos ? `${primeira} — Sem Braços` : primeira);
    } else {
      setValorUnitario(Math.round(p.preco_venda * 1.1 * 100) / 100);
      if (p.categoria === "Cabeceiras e Baús" || ehCategoriaSofa(p.categoria)) setTecidoSel("Suede"); // só pra filtrar a cor, não muda o preço
    }
  }

  function estoqueDisponivel(): number {
    if (!produtoSelecionado) return 0;
    if (produtoSelecionado.tipo_precificacao === "espessura") {
      const v = produtoSelecionado.produto_variantes.find((vv) => vv.nome_variante === espessuraSel);
      return v?.estoque || 0;
    }
    if (produtoSelecionado.tipo_precificacao === "tecido") {
      const v = produtoSelecionado.produto_variantes.find((vv) => vv.nome_variante === `${tecidoSel}${sufixoBracos()}`);
      return v?.estoque || 0;
    }
    if (produtoSelecionado.tipo_precificacao === "tecido_peca") {
      if (pecaSel === "2" || pecaSel === "3") return estoquePecaConjunto(pecaSel);
      if (pecaSel === "conjunto") return Math.min(estoquePecaConjunto("2"), estoquePecaConjunto("3"));
      return 0;
    }
    return produtoSelecionado.quantidade_estoque || 0;
  }

  function varianteAtualId(): string | null {
    if (!produtoSelecionado) return null;
    if (produtoSelecionado.tipo_precificacao === "espessura") {
      return (
        produtoSelecionado.produto_variantes.find((v) => v.nome_variante === espessuraSel)?.id ||
        null
      );
    }
    if (produtoSelecionado.tipo_precificacao === "tecido") {
      return (
        produtoSelecionado.produto_variantes.find((v) => v.nome_variante === `${tecidoSel}${sufixoBracos()}`)?.id ||
        null
      );
    }
    if (produtoSelecionado.tipo_precificacao === "tecido_peca" && (pecaSel === "2" || pecaSel === "3")) {
      return (
        produtoSelecionado.produto_variantes.find((v) => v.nome_variante === nomeVarianteConjunto(pecaSel))
          ?.id || null
      );
    }
    // "conjunto" não tem um único id — vira dois itens separados no carrinho
    return null;
  }

  // Braços de almofada — opcional só nesses 4 produtos específicos. Agora é
  // uma variação de estoque de verdade (cada combinação tecido/peça tem uma
  // versão "Com Braços" e uma "Sem Braços" cadastrada separadamente), não
  // mais um acréscimo de preço por cima — o preço e o estoque vêm direto da
  // variante escolhida.
  const PRODUTOS_COM_BRACOS_ALMOFADA = [
    "SOFÁ ITÁLIA COM CHAISE",
    "SOFÁ TURQUIA 2 LUGARES",
    "SOFÁ TURQUIA 3 LUGARES",
    "SOFÁ TURQUIA 2 E 3 LUGARES",
  ];

  function mostrarOpcaoBracosAlmofada(): boolean {
    if (!produtoSelecionado) return false;
    return PRODUTOS_COM_BRACOS_ALMOFADA.includes(produtoSelecionado.nome);
  }

  // sufixo que entra no nome_variante pra achar a linha de estoque certa —
  // aceita um valor "override" pra usar dentro do mesmo clique que muda o
  // bracosAlmofada (o estado ainda não teria atualizado a tempo)
  function sufixoBracos(bracosOverride?: boolean): string {
    if (!mostrarOpcaoBracosAlmofada()) return "";
    const usar = bracosOverride !== undefined ? bracosOverride : bracosAlmofada;
    return usar ? " — Com Braços" : " — Sem Braços";
  }

  useEffect(() => {
    supabase
      .from("promocao_config")
      .select("ativo, percentual, nome, categorias")
      .eq("id", 1)
      .maybeSingle()
      .then(({ data }) => {
        if (data) setPromo({ ...data, percentual: Number(data.percentual) });
      });
  }, []);

  // Aplica o desconto da promoção automaticamente nos estofados escolhidos
  // lá na Administração. O valor entra no mesmo campo de desconto do item,
  // então o resto do fluxo (a prazo, comprovante, relatório) não muda.
  useEffect(() => {
    if (!promo?.ativo || promo.percentual <= 0 || !produtoSelecionado || descontoManualRef.current) return;
    if (!promo.categorias.includes(produtoSelecionado.categoria)) return;
    const base = valorAVistaAtual() * quantidade;
    if (base <= 0) return;
    setDescontoItem(String(Math.round(base * promo.percentual) / 100));
    setMotivoDescontoItem(`${promo.nome} ${promo.percentual}%`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promo, produtoSelecionado, tecidoSel, espessuraSel, pecaSel, bracosAlmofada, quantidade]);

  function valorAVistaAtual(): number {
    if (!produtoSelecionado) return 0;
    if (produtoSelecionado.tipo_precificacao === "espessura") {
      return (
        produtoSelecionado.produto_variantes.find((v) => v.nome_variante === espessuraSel)
          ?.preco_avista || 0
      );
    }
    if (produtoSelecionado.tipo_precificacao === "tecido") {
      return (
        produtoSelecionado.produto_variantes.find((v) => v.nome_variante === `${tecidoSel}${sufixoBracos()}`)
          ?.preco_avista || 0
      );
    }
    if (produtoSelecionado.tipo_precificacao === "tecido_peca") {
      if (pecaSel === "2" || pecaSel === "3") return precoPecaConjunto(pecaSel);
      if (pecaSel === "conjunto") return precoPecaConjunto("2") + precoPecaConjunto("3");
      return 0;
    }
    return produtoSelecionado.preco_venda;
  }

  function mostrarTecidoCor(): boolean {
    if (!produtoSelecionado) return false;
    return (
      produtoSelecionado.tipo_precificacao === "tecido" ||
      produtoSelecionado.tipo_precificacao === "tecido_peca" ||
      produtoSelecionado.categoria === "Cabeceiras e Baús" ||
      ehCategoriaSofa(produtoSelecionado.categoria)
    );
  }

  function precisaCorSimples(): boolean {
    if (!produtoSelecionado) return false;
    if (mostrarTecidoCor()) return false; // cabeceiras/tecido já têm cor via tecido
    return produtoSelecionado.categoria === "Puffs";
  }

  function corExtraTecidoPeca(): string {
    if (corManual.trim()) return ` — ${corManual.trim()}`;
    const cor = tecidosCores.find((c) => c.tecido === tecidoSel && c.codigo === corSel);
    return cor ? ` — Cor ${cor.codigo} (${cor.nome})` : "";
  }

  function corTexto(): string | null {
    if (!produtoSelecionado) return null;
    let base: string | null = null;
    if (produtoSelecionado.tipo_precificacao === "espessura") base = `Espessura ${espessuraSel}`;
    else if (produtoSelecionado.tipo_precificacao === "tecido_peca") {
      // a cor (selecionada ou digitada) é um detalhe descritivo somado ao
      // tecido — o estoque continua sendo controlado só por tecido+peça,
      // igual já era, mas a cor escolhida agora aparece na nota
      const corExtra = corExtraTecidoPeca();
      if (pecaSel === "conjunto") base = `${tecidoSel}${corExtra} — Conjunto 2 + 3 Lugares`;
      else if (pecaSel === "2" || pecaSel === "3") base = `${tecidoSel}${corExtra} — ${pecaSel} Lugares`;
    } else if (mostrarTecidoCor()) {
      if (corManual.trim()) base = `${tecidoSel} — ${corManual.trim()}`;
      else {
        const cor = tecidosCores.find((c) => c.tecido === tecidoSel && c.codigo === corSel);
        base = cor ? `${tecidoSel} — Cor ${cor.codigo} (${cor.nome})` : tecidoSel;
      }
    } else if (precisaCorSimples()) {
      if (corSimplesManual.trim()) base = corSimplesManual.trim();
      else if (corSimplesSel) {
        const cor = todasAsCores.find((c) => `${c.tecido}-${c.codigo}` === corSimplesSel);
        base = cor ? cor.nome : null;
      }
    }
    // Produtos de "Móveis Montados" (já montados, disponíveis fisicamente na
    // loja) sempre levam essa etiqueta na venda/nota/impressão — junto com a
    // cor/variação, se o produto tiver uma selecionada. Não repete isso
    // quando o item vem do Depósito ou de outra loja: a etiqueta de origem
    // já deixa claro de onde saiu, "MONTADO" só polui a notinha nesse caso.
    const vemDeOutroLugar = !!lojaBuscaProdutos && lojaBuscaProdutos !== lojaAtual;
    if (!vemDeOutroLugar && (produtoSelecionado.categoria === "Móveis Montados" || produtoSelecionado.categoria === "Importados")) {
      base = base ? `${base} — MONTADO` : "MONTADO";
    }
    if (mostrarOpcaoBracosAlmofada() && bracosAlmofada) {
      base = base ? `${base} — Braços de Almofada` : "Braços de Almofada";
    }
    if (precisaModelo() && modeloSel) {
      return base ? `${base} — Modelo ${modeloSel}` : `Modelo ${modeloSel}`;
    }
    return base;
  }

  function precisaModelo(): boolean {
    if (!produtoSelecionado) return false;
    return (
      produtoSelecionado.categoria === "Cabeceiras e Baús" ||
      PRODUTOS_COM_MODELO.includes(produtoSelecionado.nome)
    );
  }

  function adicionarAoCarrinho() {
    if (!produtoSelecionado) return;

    if (ehConjuntoSofa() && !pecaSel) {
      alert("Escolha se é 2 lugares, 3 lugares ou o conjunto completo antes de adicionar.");
      return;
    }

    const disponivel = estoqueDisponivel();
    if (tipoEntrega === "pronta" && disponivel <= 0) {
      alert(
        `"${produtoSelecionado.nome}" está sem estoque. Marque como Encomenda ou reponha o estoque em Administração.`
      );
      return;
    }
    if (tipoEntrega === "pronta" && quantidade > disponivel) {
      alert(`Só tem ${disponivel} unidade(s) em estoque pra pronta entrega.`);
      return;
    }

    let quantidadeRetirada = quantidade;
    let quantidadeEntrega = 0;
    if (formaRecebimento === "entrega") {
      quantidadeRetirada = 0;
      quantidadeEntrega = quantidade;
    } else if (formaRecebimento === "misto") {
      if (qtdRetiradaItem + qtdEntregaItem !== quantidade) {
        alert(
          `A soma de "Qtd. retirada" e "Qtd. entrega" precisa ser igual à quantidade comprada (${quantidade}).`
        );
        return;
      }
      quantidadeRetirada = qtdRetiradaItem;
      quantidadeEntrega = qtdEntregaItem;
    }

    const descontoValor = parseFloat(descontoItem) || 0;
    if (descontoValor > 0 && !motivoDescontoItem.trim()) {
      alert("Digite o motivo do desconto.");
      return;
    }
    if (descontoValor > 0 && descontoValor > valorAVistaAtual() * quantidade) {
      alert("O desconto não pode ser maior que o valor do produto.");
      return;
    }

    const itemComum = {
      categoria: produtoSelecionado.categoria,
      modelo: precisaModelo() ? modeloSel || null : null,
      tipoEntrega,
      retirada: quantidadeRetirada > 0,
      quantidadeRetirada,
      quantidadeEntrega,
      observacao: observacaoItem.trim() || null,
      origemDeposito: origemDepositoAtiva,
      origemLojaId: lojaBuscaProdutos && lojaBuscaProdutos !== lojaAtual ? lojaBuscaProdutos : null,
    };

    if (ehConjuntoSofa() && pecaSel === "conjunto") {
      // "conjunto" vira dois itens no carrinho — um pra cada peça — porque
      // cada peça tem seu próprio estoque e precisa baixar separadamente.
      // O desconto digitado é dividido entre as 2 peças proporcionalmente
      // ao valor de cada uma, senão ele se perdia (ficava sempre 0).
      const v2 = produtoSelecionado.produto_variantes.find(
        (v) => v.nome_variante === nomeVarianteConjunto("2")
      );
      const v3 = produtoSelecionado.produto_variantes.find(
        (v) => v.nome_variante === nomeVarianteConjunto("3")
      );
      const preco2 = precoPecaConjunto("2");
      const preco3 = precoPecaConjunto("3");
      const precoTotalConjunto = preco2 + preco3;
      const desconto2 =
        descontoValor > 0 && precoTotalConjunto > 0
          ? Math.round(((descontoValor * preco2) / precoTotalConjunto) * 100) / 100
          : 0;
      const desconto3 = descontoValor > 0 ? Math.round((descontoValor - desconto2) * 100) / 100 : 0;
      const aVista2ComDesconto = Math.round((preco2 - desconto2 / quantidade) * 100) / 100;
      const aVista3ComDesconto = Math.round((preco3 - desconto3 / quantidade) * 100) / 100;
      const motivoConjunto = descontoValor > 0 ? motivoDescontoItem.trim() : null;
      // Braços de Almofada também nas peças do conjunto (antes só saía na venda
      // de peça avulsa, e a encomenda/impressão ia sem essa informação)
      const bracosNaNota = mostrarOpcaoBracosAlmofada() && bracosAlmofada ? " — Braços de Almofada" : "";
      setCarrinho((atual) => [
        ...atual,
        {
          ...itemComum,
          produtoId: produtoSelecionado.id,
          nome: produtoSelecionado.nome,
          quantidade,
          valorUnitario: Math.round(aVista2ComDesconto * 1.1 * 100) / 100,
          valorAVista: aVista2ComDesconto,
          varianteId: v2?.id || null,
          varianteNome: nomeVarianteConjunto("2"),
          cor: `${tecidoSel}${corExtraTecidoPeca()} — 2 Lugares${bracosNaNota}`,
          desconto: desconto2,
          motivoDesconto: desconto2 > 0 ? motivoConjunto : null,
        },
        {
          ...itemComum,
          produtoId: produtoSelecionado.id,
          nome: produtoSelecionado.nome,
          quantidade,
          valorUnitario: Math.round(aVista3ComDesconto * 1.1 * 100) / 100,
          valorAVista: aVista3ComDesconto,
          varianteId: v3?.id || null,
          varianteNome: nomeVarianteConjunto("3"),
          cor: `${tecidoSel}${corExtraTecidoPeca()} — 3 Lugares${bracosNaNota}`,
          desconto: desconto3,
          motivoDesconto: desconto3 > 0 ? motivoConjunto : null,
        },
      ]);
    } else {
      // O desconto sempre é tirado do valor à vista primeiro — o valor "a
      // prazo" (com +10%) é recalculado por cima do à vista já descontado,
      // pra não ficar resto de centavos nem bagunçar o lucro no Movimento.
      const aVistaComDesconto =
        Math.round((valorAVistaAtual() - descontoValor / quantidade) * 100) / 100;
      setCarrinho((atual) => [
        ...atual,
        {
          ...itemComum,
          produtoId: produtoSelecionado.id,
          nome: produtoSelecionado.nome,
          quantidade,
          valorUnitario: Math.round(aVistaComDesconto * 1.1 * 100) / 100,
          valorAVista: aVistaComDesconto,
          varianteId: varianteAtualId(),
          varianteNome:
            produtoSelecionado.tipo_precificacao === "espessura"
              ? espessuraSel
              : produtoSelecionado.tipo_precificacao === "tecido"
              ? tecidoSel
              : produtoSelecionado.tipo_precificacao === "tecido_peca" && (pecaSel === "2" || pecaSel === "3")
              ? nomeVarianteConjunto(pecaSel)
              : null,
          cor: corTexto(),
          desconto: descontoValor,
          motivoDesconto: descontoValor > 0 ? motivoDescontoItem.trim() : null,
        },
      ]);
    }

    setProdutoSelecionado(null);
    setBuscaProduto("");
    setQuantidade(1);
    setValorUnitario(0);
    setTipoEntrega("pronta");
    setCorSel("");
    setCorManual("");
    setCorSimplesSel("");
    setCorSimplesManual("");
    setModeloSel("");
    setObservacaoItem("");
    setDescontoItem("");
    setMotivoDescontoItem("");
    setDividirRecebimentoItem(false);
    setBracosAlmofada(false);
  }

  function removerDoCarrinho(idx: number) {
    setCarrinho((atual) => atual.filter((_, i) => i !== idx));
  }

  // Carrega o item de volta no formulário de adicionar produto, pra poder
  // ajustar quantidade/desconto/observação (e tecido/peça, quando dá pra
  // reconhecer certinho) — depois é só clicar em "Adicionar produto" de
  // novo. Remove o item antigo do carrinho ao mesmo tempo.
  function editarItemDoCarrinho(idx: number) {
    const item = carrinho[idx];
    const produto = produtos.find((p) => p.id === item.produtoId);
    if (!produto) {
      alert("Não encontrei mais esse produto no catálogo pra editar — remova e adicione de novo.");
      return;
    }

    selecionarProduto(produto);
    descontoManualRef.current = true;
    setQuantidade(item.quantidade);
    setTipoEntrega(item.tipoEntrega);
    setObservacaoItem(item.observacao || "");
    setDescontoItem(item.desconto ? String(item.desconto) : "");
    setMotivoDescontoItem(item.motivoDesconto || "");

    if (item.varianteNome) {
      if (produto.tipo_precificacao === "espessura") {
        setEspessuraSel(item.varianteNome);
        const v = produto.produto_variantes.find((vv) => vv.nome_variante === item.varianteNome);
        if (v) setValorUnitario(Math.round(v.preco_avista * 1.1 * 100) / 100);
      } else if (produto.tipo_precificacao === "tecido") {
        setTecidoSel(item.varianteNome);
        const v = produto.produto_variantes.find((vv) => vv.nome_variante === item.varianteNome);
        if (v) setValorUnitario(Math.round(v.preco_avista * 1.1 * 100) / 100);
      } else if (produto.tipo_precificacao === "tecido_peca") {
        const match = item.varianteNome.match(/^(.+) — (2|3) Lugares$/);
        if (match) {
          const [, tecido, peca] = match;
          setTecidoSel(tecido);
          setPecaSel(peca as "2" | "3");
          const v = produto.produto_variantes.find((vv) => vv.nome_variante === item.varianteNome);
          if (v) setValorUnitario(Math.round(v.preco_avista * 1.1 * 100) / 100);
        }
      }
    }

    removerDoCarrinho(idx);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const subtotalCarrinho = carrinho.reduce((s, i) => s + i.valorUnitario * i.quantidade, 0);
  const subtotalAVista = carrinho.reduce((s, i) => s + i.valorAVista * i.quantidade, 0);

  /* ---------------- Pagamento ----------------
     O valor de cada forma é o que o CLIENTE REALMENTE vai pagar — digitado
     direto, sem conta escondida. Se a forma for Crédito parcelado, o
     acréscimo de 10% já deve estar embutido nesse valor (calculamos um
     valor sugerido automaticamente quando a forma muda, mas o caixa pode
     ajustar como quiser). */
  function baseImplicita(p: { forma: FormaPagamento | "Na entrega" | ""; parcelas: number; valor: number }) {
    const ehParcelado = (p.forma === "Crédito" || p.forma === "Link") && p.parcelas > 1;
    return ehParcelado ? Math.round((p.valor / 1.1) * 100) / 100 : p.valor;
  }

  function valorSugerido(base: number, forma: FormaPagamento | "Na entrega" | "", parcelas: number) {
    const ehParcelado = (forma === "Crédito" || forma === "Link") && parcelas > 1;
    return ehParcelado ? Math.round(base * 1.1 * 100) / 100 : Math.round(base * 100) / 100;
  }

  const total = Math.round(pagamentos.reduce((s, p) => s + (p.valor || 0), 0) * 100) / 100;
  const baseTotalImplicita = pagamentos.reduce((s, p) => s + baseImplicita(p), 0);
  const acrescimo = Math.round((total - baseTotalImplicita) * 100) / 100;
  const todasFormasEscolhidas = pagamentos.every((p) => p.forma);
  const diferencaDoEsperado = Math.round((total - subtotalAVista) * 100) / 100;

  function irParaPagamento() {
    setPagamentos([{ forma: "", parcelas: 1, valor: subtotalAVista }]);
    setPasso(3);
  }

  function atualizarPagamento(idx: number, mudanca: Partial<PagamentoParte>) {
    setPagamentos((atual) => {
      let novo = atual.map((p, i) => {
        if (i !== idx) return p;
        const atualizado = { ...p, ...mudanca };
        // se mudou a forma/parcelas, sugere um valor novo a partir do que já
        // estava lá (o caixa pode digitar por cima se quiser outro valor)
        if (mudanca.forma !== undefined || mudanca.parcelas !== undefined) {
          const base = baseImplicita(p);
          atualizado.valor = valorSugerido(base, atualizado.forma, atualizado.parcelas);
        }
        return atualizado;
      });
      // "Na entrega" = o que sobra do valor da venda depois do que o cliente paga agora; acompanha sozinho
      const iEnt = novo.findIndex((p) => p.forma === "Na entrega");
      if (iEnt !== -1 && (idx !== iEnt || mudanca.forma !== undefined) && (mudanca.valor !== undefined || mudanca.forma !== undefined || mudanca.parcelas !== undefined)) {
        const outros = novo.reduce((s, p, i) => (i === iEnt ? s : s + (p.valor || 0)), 0);
        novo = novo.map((p, i) =>
          i === iEnt ? { ...p, parcelas: 1, valor: Math.max(Math.round((subtotalAVista - outros) * 100) / 100, 0) } : p
        );
      }
      return novo;
    });
  }

  // cliente paga só uma parte agora e o resto quando receber o produto
  function iniciarPagamentoNaEntrega() {
    setPagamentos([
      { forma: "", parcelas: 1, valor: 0 },
      { forma: "Na entrega", parcelas: 1, valor: subtotalAVista },
    ]);
    setDescontoVendaGeral("");
    setMotivoDescontoVendaGeral("");
    setCustoAdicional("");
    setDescricaoCustoAdicional("");
  }

  // Único jeito de dar desconto agora é por aqui (ou no desconto de cada
  // produto) — o campo "quanto o cliente vai pagar" fica travado (calculado
  // sozinho) quando só tem 1 forma de pagamento, pra não dar pra digitar
  // qualquer valor sem deixar rastro. Esse desconto é distribuído entre os
  // produtos na hora de fechar a venda, então aparece certinho no filtro de
  // desconto em Notas.
  // base do pagamento já somando o custo adicional (frete etc.) e
  // descontando o desconto geral — os dois mexem no mesmo valor final
  function baseComAjustes(descontoOverride?: number, custoOverride?: number): number {
    const descontoNum = descontoOverride !== undefined ? descontoOverride : parseFloat(descontoVendaGeral) || 0;
    const custoNum = custoOverride !== undefined ? custoOverride : parseFloat(custoAdicional) || 0;
    return Math.max(0, Math.round((subtotalAVista + custoNum - descontoNum) * 100) / 100);
  }

  function atualizarDescontoVendaGeral(valorTexto: string) {
    setDescontoVendaGeral(valorTexto);
    if (pagamentos.length !== 1) return;
    const descontoNum = parseFloat(valorTexto) || 0;
    const baseAjustada = baseComAjustes(descontoNum, undefined);
    setPagamentos((atual) => {
      const p = atual[0];
      return [{ ...p, valor: valorSugerido(baseAjustada, p.forma, p.parcelas) }];
    });
  }

  // custo adicional (frete, montagem, etc.) — soma no valor a pagar, com
  // uma descrição obrigatória pra ficar claro o que é na nota
  function atualizarCustoAdicional(valorTexto: string) {
    setCustoAdicional(valorTexto);
    if (pagamentos.length !== 1) return;
    const custoNum = parseFloat(valorTexto) || 0;
    const baseAjustada = baseComAjustes(undefined, custoNum);
    setPagamentos((atual) => {
      const p = atual[0];
      return [{ ...p, valor: valorSugerido(baseAjustada, p.forma, p.parcelas) }];
    });
  }

  function adicionarFormaPagamento() {
    const jaAlocado = pagamentos.reduce((s, p) => s + (p.valor || 0), 0);
    const restante = Math.max(Math.round((subtotalAVista - jaAlocado) * 100) / 100, 0);
    setPagamentos((atual) => [...atual, { forma: "", parcelas: 1, valor: restante }]);
    // o desconto/custo adicional só existem pra pagamento único — ao
    // dividir, cada parte já é digitada na mão, então esconde/limpa
    setDescontoVendaGeral("");
    setMotivoDescontoVendaGeral("");
    setCustoAdicional("");
    setDescricaoCustoAdicional("");
  }

  function removerFormaPagamento(idx: number) {
    setPagamentos((atual) => {
      const restante = atual.filter((_, i) => i !== idx);
      // se voltou a ter só 1 forma, o valor dela some pro preço cheio (sem
      // desconto nenhum "escondido" de uma tentativa de dividir que não deu
      // certo) — evita ficar um desconto aplicado sem motivo registrado
      if (restante.length === 1) {
        const p = restante[0];
        return [{ ...p, valor: valorSugerido(subtotalAVista, p.forma, p.parcelas) }];
      }
      return restante;
    });
  }

  function precisaPrazoObrigatorio(): boolean {
    return (
      formaRecebimento === "entrega" ||
      (formaRecebimento === "misto" && carrinho.some((i) => i.quantidadeEntrega > 0)) ||
      carrinho.some((i) => i.tipoEntrega === "encomenda")
    );
  }

  /* ---------------- Finalizar venda ---------------- */
  // calcula o desconto "geral" dado na tela de pagamento (não some mais nos
  // produtos — fica separado, mostrado só no resumo de baixo da nota, com
  // o motivo). Reaproveitado tanto pra salvar na venda quanto pra mostrar
  // na impressão imediata.
  // Detecta desconto de verdade tanto no pagamento único quanto no
  // dividido. No dividido não dá pra saber a "forma esperada" de cada
  // parte, então usa o preço à vista como piso — é o valor mais barato que
  // existe de forma legítima; se a soma digitada ficar abaixo disso, só
  // pode ser desconto (e precisa de motivo) — evita alguém "esquecer" de
  // cobrar uma parte, seja de propósito ou sem querer.
  function calcularDescontoGeral(): { valor: number; motivo: string | null } {
    const custoAdicionalNum = parseFloat(custoAdicional) || 0;
    const baseComCusto = subtotalAVista + custoAdicionalNum;
    const valorEsperadoSemDesconto =
      pagamentos.length === 1
        ? valorSugerido(baseComCusto, pagamentos[0].forma, pagamentos[0].parcelas)
        : baseComCusto;
    const valor = Math.max(0, Math.round((valorEsperadoSemDesconto - total) * 100) / 100);
    return { valor, motivo: valor > 0 ? motivoDescontoVendaGeral.trim() || null : null };
  }

  // custo adicional (frete, montagem etc.) — sempre o que foi digitado no
  // campo, já em "a prazo" quando a forma escolhida for parcelada
  function calcularCustoAdicionalGeral(): { valor: number; descricao: string | null } {
    const custoNum = parseFloat(custoAdicional) || 0;
    if (custoNum <= 0) return { valor: 0, descricao: null };
    const valorAprazo =
      pagamentos.length === 1 ? valorSugerido(custoNum, pagamentos[0].forma, pagamentos[0].parcelas) : custoNum;
    return { valor: Math.round(valorAprazo * 100) / 100, descricao: descricaoCustoAdicional.trim() || null };
  }

  async function finalizarVenda() {
    if (!todasFormasEscolhidas) {
      alert("Escolha a forma de pagamento em todas as linhas antes de finalizar.");
      return;
    }
    {
      const entrega = pagamentos.find((p) => p.forma === "Na entrega");
      if (entrega) {
        const pagoAgora = pagamentos.filter((p) => p.forma !== "Na entrega").reduce((s, p) => s + (p.valor || 0), 0);
        if (pagoAgora <= 0 || entrega.valor <= 0) {
          alert('Na opção "Na entrega" precisa ter um valor pago agora e um valor restante maior que zero.');
          return;
        }
        if (vendaSemCliente) {
          alert("Para deixar parte do pagamento para a entrega, a venda precisa ter o cliente cadastrado.");
          return;
        }
      }
    }
    if (total <= 0) {
      alert("O valor total da venda precisa ser maior que zero.");
      return;
    }
    // checa o desconto de verdade — compara com o valor "esperado" pra essa
    // forma/parcelas específica (que já é menor quando é à vista, isso é
    // normal e não é desconto). Só conta como desconto de fato quando o
    // valor cobrado é MENOR do que isso — daí sim precisa de motivo. Vale
    // pro pagamento único E pro dividido (pra não dar de digitar um valor
    // bem menor sem deixar rastro nenhum).
    {
      const { valor: descontoDetectado } = calcularDescontoGeral();
      if (descontoDetectado > 0 && !motivoDescontoVendaGeral.trim()) {
        alert(
          pagamentos.length > 1
            ? "O total dos pagamentos está abaixo do valor mínimo à vista do carrinho. Preencha o motivo do desconto antes de finalizar."
            : "Preencha o motivo do desconto adicional antes de finalizar."
        );
        return;
      }
    }
    if (parseFloat(custoAdicional) > 0 && !descricaoCustoAdicional.trim()) {
      alert("Preencha a descrição do custo adicional (ex: frete) antes de finalizar.");
      return;
    }
    if (precisaPrazoObrigatorio() && !prazoEntregaMaximo) {
      alert("Preencha o prazo máximo de entrega — é obrigatório quando tem item de entrega ou encomenda.");
      return;
    }
    if (!lojaAtual) {
      alert("Selecione uma loja ativa no menu lateral antes de vender.");
      return;
    }

    // Caixa fechado? pergunta o valor em dinheiro que tem no caixa e já abre
    // na hora, sem sair da tela de venda.
    let turnoParaUsar = turnoAtual;
    if (!turnoParaUsar) {
      const valorDigitado = prompt(
        "O caixa está fechado. Quanto tem em dinheiro no caixa agora (fundo inicial)? Digite 0 se não tiver nada."
      );
      if (valorDigitado === null) return; // cancelou

      const fundoInicial = Number(valorDigitado.replace(",", "."));
      if (isNaN(fundoInicial) || fundoInicial < 0) {
        alert("Valor inválido. Digite um número (ex: 100 ou 100,50).");
        return;
      }

      const { data: caixasLoja, error: erroCaixas } = await supabase
        .from("caixas")
        .select("id")
        .eq("loja_id", lojaAtual)
        .eq("ativo", true)
        .order("nome")
        .limit(1);
      if (erroCaixas || !caixasLoja || caixasLoja.length === 0) {
        alert("Essa loja ainda não tem nenhum caixa cadastrado. Vá em Administração → Caixas e cadastre um primeiro.");
        return;
      }
      const { data: novoTurno, error: erroAbrir } = await supabase
        .from("turnos_caixa")
        .insert({ caixa_id: caixasLoja[0].id, fundo_inicial: fundoInicial, status: "aberto", loja_id: lojaAtual })
        .select("id")
        .single();
      let turnoAberto = novoTurno;
      if (erroAbrir?.code === "23505") {
        // outra aba/pessoa abriu o caixa ao mesmo tempo: usa o que já está aberto
        const { data: existente } = await supabase
          .from("turnos_caixa")
          .select("id")
          .eq("caixa_id", caixasLoja[0].id)
          .eq("status", "aberto")
          .order("aberto_em", { ascending: false })
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle();
        turnoAberto = existente;
      } else if (erroAbrir) {
        alert("Erro ao abrir o caixa: " + erroAbrir.message);
        return;
      }
      if (!turnoAberto) {
        alert("Erro ao abrir o caixa: tente novamente.");
        return;
      }
      turnoParaUsar = turnoAberto;
      setTurnoAtual(turnoAberto);
    }

    setSalvando(true);

    try {
      let clienteId: string | null;

      if (vendaSemCliente) {
        // venda rápida — não cria nem atualiza nenhum cadastro de cliente
        clienteId = null;
      } else {
        clienteId = await salvarOuAtualizarCliente();
      }

      // guarda a rota escolhida para esse povoado: da próxima vez já vem sozinha
      if (povoado.trim() && rotaSelecionadaId && lojaAtual) {
        gravarRotaDoPovoado(lojaAtual, povoado, rotaSelecionadaId).catch(() => {});
      }

      const formaResumo = pagamentos.length > 1 ? "Dividido" : (pagamentos[0].forma as FormaPagamento);

      const { data: venda, error: erroVenda } = await supabase
        .from("vendas")
        .insert({
          turno_caixa_id: turnoParaUsar?.id || null,
          cliente_id: clienteId,
          forma_pagamento: formaResumo,
          parcelas:
            pagamentos.length === 1 && (pagamentos[0].forma === "Crédito" || pagamentos[0].forma === "Link")
              ? pagamentos[0].parcelas
              : 1,
          subtotal: baseTotalImplicita,
          ajuste: acrescimo,
          total,
          prazo_entrega_maximo: prazoEntregaMaximo || null,
          prazo_dias_uteis: prazoDiasUteis,
          forma_recebimento: formaRecebimento,
          loja_id: lojaAtual,
          rota_id: rotaSelecionadaId || null,
          rota_nome: rotaSelecionadaId ? rotasDisponiveis.find((r) => r.id === rotaSelecionadaId)?.nome || null : null,
          rota_cidade: rotaSelecionadaId ? rotasDisponiveis.find((r) => r.id === rotaSelecionadaId)?.cidade || null : null,
          rota_cor: rotaSelecionadaId ? rotasDisponiveis.find((r) => r.id === rotaSelecionadaId)?.cor || null : null,
          desconto_geral: calcularDescontoGeral().valor,
          motivo_desconto_geral: calcularDescontoGeral().motivo,
          custo_adicional: calcularCustoAdicionalGeral().valor,
          descricao_custo_adicional: calcularCustoAdicionalGeral().descricao,
        })
        .select("id, numero_pedido")
        .single();
      if (erroVenda) throw erroVenda;

      const pagamentosParaInserir = pagamentos.map((p) => ({
        venda_id: venda.id,
        forma_pagamento: p.forma as FormaPagamento,
        parcelas: p.forma === "Crédito" || p.forma === "Link" ? p.parcelas : 1,
        valor: p.valor,
      }));
      const { error: erroPagamentos } = await supabase.from("venda_pagamentos").insert(pagamentosParaInserir);
      if (erroPagamentos) throw erroPagamentos;

      // Cliente vai retirar (parcial ou total) + prazo do mesmo dia (ou sem prazo)
      // = já levou a parte de retirada na hora. Prazo pra outro dia = "vai levar
      // depois", com botão de confirmar quando ele vier buscar (igual encomenda).
      // O mesmo vale pra entrega em domicílio: prazo pra outro dia = fica
      // pendente até confirmar que foi entregue; sem prazo (ou prazo hoje) =
      // já sai como entregue.
      // Exceção: item marcado como "encomenda" sempre fica pendente, mesmo
      // com prazo pra hoje — o prazo aqui é só uma previsão, não significa
      // que o produto já está pronto/na loja, então precisa de confirmação
      // manual (botão ENTREGUE) e não deve ser marcado como entregue sozinho.
      const hojeStr = new Date().toISOString().slice(0, 10);
      const prazoEhHojeOuVazio = !prazoEntregaMaximo || prazoEntregaMaximo === hojeStr;

      // desconto adicional dado na tela de pagamento (não por produto) —
      // O desconto adicional (dado na tela de pagamento) não mexe mais no
      // valor de cada produto — fica só como um registro geral na venda
      // (vendas.desconto_geral), mostrado no resumo de baixo da nota com o
      // motivo. Os itens ficam com o valor cheio.
      const itensParaInserir = carrinho.map((item) => {
        const totalItemFinal = Math.round(item.valorUnitario * item.quantidade * 100) / 100;
        return {
          venda_id: venda.id,
          produto_id: item.produtoId,
          variante_id: item.varianteId,
          nome_produto: item.nome,
          variante: item.cor || item.varianteNome,
          quantidade: item.quantidade,
          valor_unitario: item.valorUnitario,
          total: totalItemFinal,
          tipo_entrega: item.tipoEntrega,
          status_entrega:
            item.tipoEntrega === "encomenda"
              ? "encomenda"
              : item.quantidadeRetirada > 0 || item.quantidadeEntrega > 0
              ? prazoEhHojeOuVazio
                ? "entregue"
                : "encomenda"
              : null,
          data_entregue:
            item.tipoEntrega !== "encomenda" &&
            (item.quantidadeRetirada > 0 || item.quantidadeEntrega > 0) &&
            prazoEhHojeOuVazio
              ? new Date().toISOString()
              : null,
          retirada: item.retirada,
          quantidade_retirada: item.quantidadeRetirada,
          quantidade_entrega: item.quantidadeEntrega,
          observacao: item.observacao,
          desconto: item.desconto || 0,
          motivo_desconto: item.motivoDesconto,
          categoria: item.categoria,
          origem_deposito: item.origemDeposito || false,
          origem_loja_id: item.origemLojaId || null,
        };
      });
      const { error: erroItens } = await supabase.from("venda_itens").insert(itensParaInserir);
      if (erroItens) throw erroItens;

      for (const item of carrinho) {
        if (item.tipoEntrega !== "pronta") continue;
        const lojaParaBaixa = item.origemLojaId || lojaAtual;
        await ajustarEstoqueLoja(supabase, lojaParaBaixa, item.produtoId, item.varianteId, -item.quantidade);
      }

      if (turnoParaUsar?.id) {
        const { data: turno } = await supabase
          .from("turnos_caixa")
          .select("total_vendido, total_dinheiro, total_pix, total_debito, total_credito, total_link")
          .eq("id", turnoParaUsar.id)
          .single();
        if (turno) {
          const totaisAtualizados: Record<string, number> = {
            // a parte "Na entrega" ainda não foi recebida: só entra no caixa quando o cliente pagar
            total_vendido: (turno.total_vendido || 0) + total - pagamentos.filter((p) => p.forma === "Na entrega").reduce((s, p) => s + p.valor, 0),
            total_dinheiro: turno.total_dinheiro || 0,
            total_pix: turno.total_pix || 0,
            total_debito: turno.total_debito || 0,
            total_credito: turno.total_credito || 0,
            total_link: turno.total_link || 0,
          };
          for (const p of pagamentos) {
            if (p.forma === "Na entrega") continue;
            const campoForma =
              p.forma === "Dinheiro"
                ? "total_dinheiro"
                : p.forma === "Pix"
                ? "total_pix"
                : p.forma === "Débito"
                ? "total_debito"
                : p.forma === "Link"
                ? "total_link"
                : "total_credito";
            totaisAtualizados[campoForma] += p.valor;
          }
          await supabase.from("turnos_caixa").update(totaisAtualizados).eq("id", turnoParaUsar.id);
        }
      }

      const { data: lojaData } = await supabase.from("lojas").select("*").eq("id", lojaAtual).maybeSingle();
      setLojaInfo(lojaData as LojaCompleta | null);

      registrarAuditoria({
        lojaId: lojaAtual,
        categoria: "Vendas",
        acao: "criacao",
        registroTipo: "venda",
        registroId: venda.id,
        registroNome: `Pedido #${venda.numero_pedido}`,
        numeroPedido: venda.numero_pedido,
        descricao: `Venda #${venda.numero_pedido} criada — ${formatarMoeda(total)} (${formaResumo})`,
        dadosDepois: {
          total,
          forma_pagamento: formaResumo,
          cliente: vendaSemCliente ? "Venda sem cliente" : nome,
          quantidade_itens: carrinho.length,
        },
      });

      const rotaEscolhida = rotaSelecionadaId ? rotasDisponiveis.find((r) => r.id === rotaSelecionadaId) : null;
      const { valor: descontoGeralFinal, motivo: motivoDescontoGeralFinal } = calcularDescontoGeral();
      const { valor: custoAdicionalFinal, descricao: descricaoCustoAdicionalFinal } = calcularCustoAdicionalGeral();
      setVendaConcluida({
        total,
        forma: formaResumo,
        numeroPedido: venda.numero_pedido,
        pagamentos,
        rotaNome: rotaEscolhida?.nome || null,
        rotaCor: rotaEscolhida?.cor || null,
        descontoGeral: descontoGeralFinal,
        motivoDescontoGeral: motivoDescontoGeralFinal,
        custoAdicional: custoAdicionalFinal,
        descricaoCustoAdicional: descricaoCustoAdicionalFinal,
        formaRecebimento,
      });
      setPasso(4);
      carregarProdutos();
    } catch (erro: unknown) {
      // eslint-disable-next-line no-console
      console.error("Erro ao finalizar venda:", erro);
      const erroObj = erro as { message?: string; details?: string; hint?: string; code?: string } | null;
      const partes = [erroObj?.message, erroObj?.details, erroObj?.hint].filter(Boolean);
      const mensagem =
        partes.length > 0
          ? partes.join(" — ")
          : typeof erro === "string"
          ? erro
          : "Não deu pra identificar a causa exata — veja o console do navegador (F12) para mais detalhes.";
      alert("Erro ao finalizar a venda: " + mensagem);
    } finally {
      setSalvando(false);
    }
  }

  function novaVenda() {
    setNome("");
    setCpf("");
    setSemCpf(false);
    setCelulares([{ numero: "", responsavel: "" }]);
    setEndereco("");
    setBairro("");
    setNumero("");
    setSemNumero(false);
    setComplemento("");
    setCidade("");
    setPovoado("");
    setRotaSelecionadaId("");
    setRotaSugeridaAplicada(false);
    setOrigemRotaSugerida(null);
    setClienteIdExistente(null);
    setDataNascimentoCliente(null);
    setVendaSemCliente(false);
    setClienteRetira(false);
    setFormaRecebimento("retirada");
    setCarrinho([]);
    setPagamentos([{ forma: "", parcelas: 1, valor: 0 }]);
    setPrazoEntregaMaximo("");
    setPrazoDiasUteis(null);
    setDescontoVendaGeral("");
    setMotivoDescontoVendaGeral("");
    setCustoAdicional("");
    setDescricaoCustoAdicional("");
    setVendaConcluida(null);
    setFormatoImpressao("a4");
    setLojaBuscaProdutos(lojaAtual);
    setOrigemDepositoAtiva(false);
    setPasso(1);
  }

  const produtosFiltrados = produtos.filter((p) => {
    if (buscaProduto && !normalizarBusca(p.nome).includes(normalizarBusca(buscaProduto))) return false;
    // digitando, a busca vale pra todas as categorias
    if (!buscaProduto.trim() && categoriaAberta && p.categoria !== categoriaAberta) return false;
    return true;
  });

  return (
    <div className="p-8">
      <h1 className="font-display text-3xl text-madeira-900">Nova venda</h1>
      <p className="text-madeira-600 mt-1 mb-8">
        Cadastre o cliente, monte o pedido e feche a venda.
      </p>

      <div className="flex gap-6 mb-8 border-b border-estofado-100 pb-3 text-sm font-medium">
        <span className={passo === 1 ? "text-madeira-900" : "text-madeira-400"}>1. Cliente</span>
        <span className={passo === 2 ? "text-madeira-900" : "text-madeira-400"}>2. Produtos</span>
        <span className={passo === 3 ? "text-madeira-900" : "text-madeira-400"}>3. Pagamento</span>
      </div>

      {/* PASSO 1: CLIENTE */}
      {passo === 1 && (
        <div className="card p-6 max-w-lg">
          <label className="flex items-center gap-2 mb-4 p-3 bg-madeira-50 rounded cursor-pointer">
            <input
              type="checkbox"
              checked={vendaSemCliente}
              onChange={(e) => setVendaSemCliente(e.target.checked)}
            />
            <span className="text-sm font-medium text-madeira-800">
              Venda rápida — sem dados do cliente
            </span>
          </label>

          {vendaSemCliente ? (
            <button className="btn-primario w-full" onClick={irParaProdutos}>
              Ir para produtos →
            </button>
          ) : (
          <div className="space-y-4">
            <label className="block relative">
              <span className="text-xs text-madeira-600 mb-1 block">Nome do cliente</span>
              <input
                className="input-base"
                value={nome}
                onChange={(e) => aoMudarNome(e.target.value)}
                onFocus={() => sugestoesNome.length > 0 && setMostrarSugestoesNome(true)}
                onBlur={() => setTimeout(() => setMostrarSugestoesNome(false), 150)}
                autoComplete="off"
              />
              {mostrarSugestoesNome && sugestoesNome.length > 0 && (
                <div className="absolute z-20 left-0 right-0 top-full mt-1 bg-white border border-madeira-200 rounded shadow-lg max-h-56 overflow-y-auto">
                  {sugestoesNome.map((c) => (
                    <div
                      key={c.id}
                      className="px-3 py-2 text-sm hover:bg-madeira-50 cursor-pointer border-b border-estofado-100 last:border-0"
                      onMouseDown={() => selecionarSugestaoNome(c)}
                    >
                      <span className="block">{c.nome}</span>
                      {c.cpf && (
                        <span className="block text-xs text-madeira-400">{formatarCpfExibicao(c.cpf)}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </label>

            <label className="block">
              <span className="text-xs text-madeira-600 mb-1 block">CPF</span>
              <input
                className="input-base"
                value={cpf}
                onChange={(e) => aoMudarCpf(e.target.value)}
                placeholder="000.000.000-00"
                disabled={semCpf}
              />
              <label className="flex items-center gap-2 mt-2 text-xs text-madeira-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={semCpf}
                  onChange={(e) => {
                    setSemCpf(e.target.checked);
                    if (e.target.checked) {
                      setCpf("");
                      setCpfInfo("");
                    }
                  }}
                />
                Sem CPF
              </label>
              {cpfInfo && <p className={`text-xs mt-1 ${cpfInfoCor}`}>{cpfInfo}</p>}
            </label>

            <div>
              <span className="text-xs text-madeira-600 mb-1 block">Celular</span>
              {celulares.map((c, idx) => (
                <div key={idx} className="flex gap-2 mb-2 items-start">
                  <input
                    className="input-base"
                    value={c.numero}
                    onChange={(e) => atualizarCelular(idx, e.target.value)}
                    placeholder="(79) 9 9999-9999"
                  />
                  <input
                    className="input-base"
                    value={c.responsavel}
                    onChange={(e) => atualizarResponsavelCelular(idx, e.target.value)}
                    placeholder="Nome do responsável (opcional)"
                  />
                  {celulares.length > 1 && (
                    <button
                      type="button"
                      className="text-xs text-red-700 mt-2.5 whitespace-nowrap"
                      onClick={() => setCelulares(celulares.filter((_, i) => i !== idx))}
                    >
                      remover
                    </button>
                  )}
                </div>
              ))}
              <button
                type="button"
                className="text-xs text-madeira-600 font-semibold"
                onClick={() => setCelulares([...celulares, { numero: "", responsavel: "" }])}
              >
                + Adicionar outro número
              </button>
            </div>

            <div>
              <p className="text-xs font-semibold text-madeira-700 mb-2">
                Como o cliente vai receber os produtos?
              </p>
              <div className={`grid ${ehItabaiana ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3"} gap-2 mb-1`}>
                {(
                  [
                    ["retirada", "Retirada na loja"],
                    ...(ehItabaiana ? ([["retirada_fabrica", "Retirada na fábrica"]] as [FormaRecebimento, string][]) : []),
                    ["entrega", "Entrega"],
                    ["misto", "Misto"],
                  ] as [FormaRecebimento, string][]
                ).map(([valor, label]) => (
                  <button
                    key={valor}
                    type="button"
                    className={`opcao-btn ${formaRecebimento === valor ? "ativo" : ""}`}
                    onClick={() => setFormaRecebimento(valor)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {formaRecebimento === "misto" && (
                <p className="text-xs text-madeira-500">
                  Você escolhe, produto por produto, se é retirada ou entrega no próximo passo.
                </p>
              )}
            </div>

            {!ehRetiradaSemEndereco && (
              <>
                <label className="block">
                  <span className="text-xs text-madeira-600 mb-1 block">Cidade</span>
                  <input
                    className="input-base"
                    value={cidade}
                    onChange={(e) => {
                      setCidade(e.target.value);
                      setRotaSugeridaAplicada(false);
                    }}
                    list="lista-cidades-conhecidas"
                  />
                  <datalist id="lista-cidades-conhecidas">
                    {cidadesConhecidas.map((c) => (
                      <option key={c} value={c} />
                    ))}
                  </datalist>
                </label>

                {rotasDisponiveis.length > 0 && (
                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">Rota de Entrega</span>
                    <select
                      className="input-base"
                      value={rotaSelecionadaId}
                      onChange={(e) => {
                        setRotaSelecionadaId(e.target.value);
                        setOrigemRotaSugerida(null);
                      }}
                    >
                      <option value="">Sem rota</option>
                      {rotasDisponiveis.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.nome} — {r.cidade}
                        </option>
                      ))}
                    </select>
                    {rotaSelecionadaId && (
                      <span className="text-xs text-madeira-500 mt-1 flex items-center gap-1">
                        <span
                          className="inline-block w-3 h-3 rounded-full"
                          style={{
                            backgroundColor: rotasDisponiveis.find((r) => r.id === rotaSelecionadaId)?.cor || "#999",
                          }}
                        />
                        {rotasDisponiveis.find((r) => r.id === rotaSelecionadaId)?.nome}
                      </span>
                    )}
                  </label>
                )}

                <label className="block">
                  <span className="text-xs text-madeira-600 mb-1 block">Povoado (se for o caso)</span>
                  <input
                    className="input-base"
                    value={povoado}
                    onChange={(e) => setPovoado(e.target.value)}
                    placeholder="Deixe em branco se não for povoado"
                    list="lista-povoados-conhecidos"
                  />
                  <datalist id="lista-povoados-conhecidos">
                    {povoadosConhecidos.map((p) => (
                      <option key={p} value={p} />
                    ))}
                  </datalist>
                </label>

                <label className="block">
                  <span className="text-xs text-madeira-600 mb-1 block">Bairro</span>
                  <input
                    className="input-base"
                    value={bairro}
                    onChange={(e) => setBairro(e.target.value)}
                    placeholder="Ex: Centro"
                  />
                </label>

                <label className="block">
                  <span className="text-xs text-madeira-600 mb-1 block">Endereço da entrega</span>
                  <input
                    className="input-base"
                    value={endereco}
                    onChange={(e) => setEndereco(e.target.value)}
                    placeholder="Rua"
                  />
                </label>

                <label className="block">
                  <span className="text-xs text-madeira-600 mb-1 block">Número da casa</span>
                  <input
                    className="input-base"
                    value={numero}
                    disabled={semNumero}
                    onChange={(e) => setNumero(e.target.value)}
                    placeholder="Ex: 120"
                  />
                  <label className="flex items-center gap-2 mt-2 text-xs text-madeira-600">
                    <input
                      type="checkbox"
                      checked={semNumero}
                      onChange={(e) => {
                        setSemNumero(e.target.checked);
                        if (e.target.checked) setNumero("");
                      }}
                    />
                    Sem número (S/N)
                  </label>
                </label>

                <label className="block">
                  <span className="text-xs text-madeira-600 mb-1 block">
                    Complemento <span className="text-madeira-400">(opcional)</span>
                  </span>
                  <input
                    className="input-base"
                    value={complemento}
                    onChange={(e) => setComplemento(e.target.value)}
                  />
                </label>
              </>
            )}

            {erroPasso1 && <p className="text-sm text-red-700 font-medium">{erroPasso1}</p>}

            <button className="btn-primario w-full" onClick={irParaProdutos}>
              Continuar para produtos
            </button>
          </div>
          )}
        </div>
      )}

      {/* PASSO 2: PRODUTOS */}
      {passo === 2 && (
        <div className="grid grid-cols-1 md:grid-cols-[380px_1fr] gap-5">
          <div className="card p-5">
            {todasLojas.length > 0 && (
              <label className="block mb-3">
                <span className="text-xs text-madeira-600 mb-1 block">Vender do estoque de</span>
                <select
                  className="input-base"
                  value={lojaBuscaProdutos || lojaAtual || ""}
                  disabled={carregandoEstoqueOutraLoja}
                  onChange={(e) => trocarLojaBusca(e.target.value)}
                >
                  <option value={lojaAtual || ""}>Loja atual</option>
                  {todasLojas
                    .filter((l) => l.id !== lojaAtual)
                    .map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.nome}
                      </option>
                    ))}
                  {depositoLojaId && <option value={depositoLojaId}>Depósito</option>}
                </select>
              </label>
            )}
            <div className="relative mb-3" ref={buscaProdutoRef}>
              <span className="text-xs text-madeira-600 mb-1 block">Buscar produto</span>
              <input
                className="input-base"
                value={buscaProduto}
                onFocus={() => setDropdownAberto(true)}
                onChange={(e) => {
                  setBuscaProduto(e.target.value);
                  setDropdownAberto(true);
                }}
                placeholder="Digite ou clique pra ver as categorias..."
              />
              {dropdownAberto && (
                <div className="absolute z-20 left-0 right-0 top-full mt-1 bg-white border border-madeira-200 rounded shadow-lg max-h-72 overflow-y-auto">
                  {!buscaProduto.trim() && (
                  <div className="flex flex-wrap gap-1 p-2 border-b border-estofado-100">
                    <button
                      type="button"
                      className={`text-xs px-2 py-1 rounded-full border ${
                        !categoriaAberta ? "bg-madeira-700 text-white" : "border-madeira-200"
                      }`}
                      onClick={() => setCategoriaAberta(null)}
                    >
                      Todas
                    </button>
                    {categorias.map((c) => (
                      <button
                        type="button"
                        key={c}
                        className={`text-xs px-2 py-1 rounded-full border font-medium ${
                          categoriaAberta === c ? "bg-madeira-700 text-white" : "border-madeira-200"
                        }`}
                        onClick={() => setCategoriaAberta(c)}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                  )}
                  {produtosFiltrados.length === 0 ? (
                    <p className="text-xs text-madeira-400 p-4 text-center">Nenhum produto encontrado.</p>
                  ) : (
                    produtosFiltrados.map((p) => {
                      const estoqueTotal =
                        p.tipo_precificacao !== "simples" && p.produto_variantes.length
                          ? p.produto_variantes.reduce((s, v) => s + v.estoque, 0)
                          : p.quantidade_estoque || 0;
                      return (
                        <div
                          key={p.id}
                          className="flex justify-between px-3 py-2 text-sm hover:bg-madeira-50 cursor-pointer border-b border-estofado-100 last:border-0"
                          onClick={() => selecionarProduto(p)}
                        >
                          <span className="flex items-center gap-2">
                            <FotoMini url={p.foto_url} nome={p.nome} tamanho={36} />
                            <span>{p.nome}</span>
                          </span>
                          <span
                            className={`text-xs font-semibold self-center ${
                              estoqueTotal > 0 ? "text-latao-500" : "text-red-600"
                            }`}
                          >
                            {estoqueTotal > 0 ? `${estoqueTotal} em estoque` : "sem estoque"}
                          </span>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {produtoSelecionado && (
              <p className="text-xs text-madeira-500 mb-3">
                {estoqueDisponivel() > 0
                  ? `${estoqueDisponivel()} em estoque`
                  : "sem estoque (pronta entrega bloqueada)"}
              </p>
            )}

            {produtoSelecionado && (
              <>
                {lojaBuscaProdutos && lojaBuscaProdutos !== lojaAtual && (
                  <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-300 rounded px-2 py-1.5 mb-3 inline-block">
                    {origemDepositoAtiva
                      ? "📦 Vindo do Depósito"
                      : `🏬 Vindo do estoque de ${todasLojas.find((l) => l.id === lojaBuscaProdutos)?.nome || "outra loja"}`}
                    {" — a baixa desse item sai de lá, não da loja atual"}
                  </p>
                )}
                {mostrarTecidoCor() && (
                  <div className="mb-3">
                    <span className="text-xs text-madeira-600 mb-1 block">Tecido</span>
                    <div className="grid grid-cols-3 gap-2">
                      {tecidosDisponiveis().map((t) => (
                        <button
                          type="button"
                          key={t}
                          className={`opcao-btn ${tecidoSel === t ? "ativo" : ""}`}
                          onClick={() => {
                            setTecidoSel(t);
                            if (ehConjuntoSofa()) {
                              atualizarValorConjunto(pecaSel, undefined, t);
                            } else {
                              atualizarValorPelaVariante(produtoSelecionado, `${t}${sufixoBracos()}`);
                            }
                          }}
                        >
                          {t}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {ehConjuntoSofa() && (
                  <div className="mb-3">
                    <span className="text-xs text-madeira-600 mb-1 block">
                      O que o cliente está comprando?
                    </span>
                    <div className="grid grid-cols-3 gap-2">
                      {(
                        [
                          ["2", "2 Lugares"],
                          ["3", "3 Lugares"],
                          ["conjunto", "Conjunto 2 + 3"],
                        ] as const
                      ).map(([valor, label]) => {
                        const semEstoque =
                          tipoEntrega === "pronta" &&
                          (valor === "conjunto"
                            ? estoquePecaConjunto("2") <= 0 || estoquePecaConjunto("3") <= 0
                            : estoquePecaConjunto(valor) <= 0);
                        return (
                          <button
                            type="button"
                            key={valor}
                            disabled={semEstoque}
                            className={`opcao-btn ${pecaSel === valor ? "ativo" : ""} ${
                              semEstoque ? "opacity-40 cursor-not-allowed" : ""
                            }`}
                            onClick={() => {
                              setPecaSel(valor);
                              atualizarValorConjunto(valor);
                            }}
                          >
                            {label}
                            {semEstoque ? " (sem estoque)" : ""}
                          </button>
                        );
                      })}
                    </div>
                    {tipoEntrega === "pronta" && (
                      <p className="text-xs text-madeira-500 mt-1">
                        2 lugares: {estoquePecaConjunto("2")} disponível(is) · 3 lugares:{" "}
                        {estoquePecaConjunto("3")} disponível(is)
                      </p>
                    )}
                  </div>
                )}

                {produtoSelecionado.tipo_precificacao === "espessura" && (
                  <div className="mb-3">
                    <span className="text-xs text-madeira-600 mb-1 block">Espessura</span>
                    <div className="grid grid-cols-3 gap-2">
                      {produtoSelecionado.produto_variantes.map((v) => (
                        <button
                          type="button"
                          key={v.nome_variante}
                          className={`opcao-btn ${espessuraSel === v.nome_variante ? "ativo" : ""}`}
                          onClick={() => {
                            setEspessuraSel(v.nome_variante);
                            atualizarValorPelaVariante(produtoSelecionado, v.nome_variante);
                          }}
                        >
                          {v.nome_variante}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="mb-3">
                  <span className="text-xs text-madeira-600 mb-1 block">Entrega</span>
                  {origemDepositoAtiva ? (
                    <p className="opcao-btn ativo text-center" style={{ cursor: "default" }}>
                      Depósito
                    </p>
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          className={`opcao-btn ${tipoEntrega === "pronta" ? "ativo" : ""}`}
                          onClick={() => setTipoEntrega("pronta")}
                        >
                          Pronta entrega
                        </button>
                        <button
                          type="button"
                          className={`opcao-btn ${tipoEntrega === "encomenda" ? "ativo" : ""}`}
                          onClick={() => setTipoEntrega("encomenda")}
                        >
                          Encomenda
                        </button>
                      </div>
                      {tipoEntrega === "encomenda" && (
                        <p className="text-xs text-madeira-500 mt-1">
                          Item de encomenda — não será descontado do estoque.
                        </p>
                      )}
                    </>
                  )}
                </div>

                {formaRecebimento === "misto" && (
                  <div className="mb-3 bg-madeira-50 rounded p-3">
                    <span className="text-xs text-madeira-600 mb-1 block">Recebimento deste produto</span>
                    <div className="grid grid-cols-3 gap-2 mb-2">
                      <button
                        type="button"
                        className={`opcao-btn ${!dividirRecebimentoItem && qtdRetiradaItem === quantidade ? "ativo" : ""}`}
                        onClick={() => {
                          setDividirRecebimentoItem(false);
                          setQtdRetiradaItem(quantidade);
                          setQtdEntregaItem(0);
                        }}
                      >
                        Retirada
                      </button>
                      <button
                        type="button"
                        className={`opcao-btn ${!dividirRecebimentoItem && qtdEntregaItem === quantidade ? "ativo" : ""}`}
                        onClick={() => {
                          setDividirRecebimentoItem(false);
                          setQtdEntregaItem(quantidade);
                          setQtdRetiradaItem(0);
                        }}
                      >
                        Entrega
                      </button>
                      <button
                        type="button"
                        className={`opcao-btn ${dividirRecebimentoItem ? "ativo" : ""}`}
                        onClick={() => {
                          setDividirRecebimentoItem(true);
                          setQtdRetiradaItem(Math.ceil(quantidade / 2));
                          setQtdEntregaItem(Math.floor(quantidade / 2));
                        }}
                        disabled={quantidade < 2}
                      >
                        Dividir
                      </button>
                    </div>
                    {dividirRecebimentoItem && (
                      <div className="grid grid-cols-2 gap-2">
                        <label className="block">
                          <span className="text-xs text-madeira-600 mb-1 block">Qtd. retirada</span>
                          <input
                            className="input-base"
                            type="number"
                            min={0}
                            value={qtdRetiradaItem}
                            onChange={(e) => setQtdRetiradaItem(Math.max(0, Number(e.target.value) || 0))}
                          />
                        </label>
                        <label className="block">
                          <span className="text-xs text-madeira-600 mb-1 block">Qtd. entrega</span>
                          <input
                            className="input-base"
                            type="number"
                            min={0}
                            value={qtdEntregaItem}
                            onChange={(e) => setQtdEntregaItem(Math.max(0, Number(e.target.value) || 0))}
                          />
                        </label>
                        {qtdRetiradaItem + qtdEntregaItem !== quantidade && (
                          <p className="text-xs text-red-700 col-span-2">
                            A soma precisa ser igual à quantidade comprada ({quantidade}). Está em{" "}
                            {qtdRetiradaItem + qtdEntregaItem}.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {mostrarTecidoCor() && (
                  <div className="mb-3">
                    <label className="block mb-2">
                      <span className="text-xs text-madeira-600 mb-1 block">Cor</span>
                      <select
                        className="input-base"
                        value={corSel}
                        onChange={(e) => {
                          setCorSel(e.target.value);
                          setCorManual("");
                        }}
                      >
                        <option value="">Selecione...</option>
                        {tecidosCores
                          .filter((c) => c.tecido === tecidoSel && c.disponivel)
                          .map((c) => (
                            <option key={c.id} value={c.codigo}>
                              Cor {c.codigo} — {c.nome}
                            </option>
                          ))}
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-xs text-madeira-600 mb-1 block">Ou digite uma cor manualmente</span>
                      <input
                        className="input-base"
                        value={corManual}
                        onChange={(e) => {
                          setCorManual(e.target.value);
                          if (e.target.value) setCorSel("");
                        }}
                        placeholder="Ex: Cinza personalizado"
                      />
                    </label>
                  </div>
                )}

                {precisaCorSimples() && (
                  <div className="mb-3">
                    <label className="block mb-2">
                      <span className="text-xs text-madeira-600 mb-1 block">Cor</span>
                      <select
                        className="input-base"
                        value={corSimplesSel}
                        onChange={(e) => {
                          setCorSimplesSel(e.target.value);
                          setCorSimplesManual("");
                        }}
                      >
                        <option value="">Selecione...</option>
                        {todasAsCores.map((c) => (
                          <option key={c.id} value={`${c.tecido}-${c.codigo}`}>
                            {c.nome} ({c.tecido})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-xs text-madeira-600 mb-1 block">Ou digite uma cor manualmente</span>
                      <input
                        className="input-base"
                        value={corSimplesManual}
                        onChange={(e) => {
                          setCorSimplesManual(e.target.value);
                          if (e.target.value) setCorSimplesSel("");
                        }}
                        placeholder="Ex: Vermelho"
                      />
                    </label>
                  </div>
                )}

                {precisaModelo() && (
                  <label className="block mb-3">
                    <span className="text-xs text-madeira-600 mb-1 block">Modelo</span>
                    <select className="input-base" value={modeloSel} onChange={(e) => setModeloSel(e.target.value)}>
                      <option value="">Selecione...</option>
                      {MODELOS.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="grid grid-cols-2 gap-3 mb-3">
                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">Quantidade</span>
                    <input
                      className="input-base"
                      type="number"
                      min={1}
                      value={quantidade}
                      onChange={(e) => setQuantidade(Number(e.target.value) || 1)}
                    />
                  </label>
                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">Valor unitário (a prazo)</span>
                    <input
                      className="input-base bg-madeira-50"
                      type="text"
                      readOnly
                      value={formatarMoeda(valorUnitario)}
                      title="Preço definido pelo cadastro do produto — não pode ser alterado aqui"
                    />
                  </label>
                </div>

                {mostrarOpcaoBracosAlmofada() && (
                  <label className="flex items-center gap-2 mb-3 text-sm text-madeira-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={bracosAlmofada}
                      onChange={(e) => {
                        const novoValor = e.target.checked;
                        setBracosAlmofada(novoValor);
                        if (ehConjuntoSofa()) {
                          atualizarValorConjunto(pecaSel, novoValor);
                        } else if (produtoSelecionado) {
                          atualizarValorPelaVariante(produtoSelecionado, `${tecidoSel}${sufixoBracos(novoValor)}`);
                        }
                      }}
                    />
                    Braços de almofada
                  </label>
                )}

                <label className="block mb-3">
                  <span className="text-xs text-madeira-600 mb-1 block">Observação (opcional)</span>
                  <input
                    className="input-base"
                    value={observacaoItem}
                    onChange={(e) => setObservacaoItem(e.target.value)}
                    placeholder="Ex: cliente pediu pra reforçar a costura"
                  />
                </label>

                <div className="grid grid-cols-2 gap-3 mb-3">
                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">Desconto nesse produto (R$, opcional)</span>
                    <input
                      className="input-base"
                      type="number"
                      value={descontoItem}
                      onChange={(e) => {
                        descontoManualRef.current = true;
                        setDescontoItem(e.target.value);
                      }}
                      placeholder="0,00"
                    />
                  </label>
                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">
                      Motivo do desconto{parseFloat(descontoItem) > 0 ? " (obrigatório)" : ""}
                    </span>
                    <input
                      className="input-base"
                      value={motivoDescontoItem}
                      onChange={(e) => setMotivoDescontoItem(e.target.value)}
                      placeholder="Ex: avaria, cliente fidelizado..."
                    />
                  </label>
                </div>

                <div className="bg-madeira-50 rounded p-3 flex justify-between items-center mb-3">
                  <span className="text-sm text-madeira-700">Total do item</span>
                  <span className="font-display text-lg">
                    {formatarMoeda(
                      valorUnitario * quantidade - (parseFloat(descontoItem) || 0) * 1.1
                    )}
                  </span>
                </div>

                <button className="btn-primario w-full" onClick={adicionarAoCarrinho}>
                  + Adicionar produto
                </button>
              </>
            )}
          </div>

          <div className="card overflow-hidden flex flex-col">
            <div className="bg-madeira-800 text-madeira-100 px-5 py-3 text-sm">
              Consumidor <strong className="block font-display text-white">{nome || "—"}</strong>
            </div>
            <div className="flex-1 p-4 overflow-y-auto min-h-[160px]">
              {carrinho.length === 0 ? (
                <p className="text-madeira-400 text-sm text-center py-8">Nenhum produto adicionado ainda.</p>
              ) : (
                carrinho.map((item, idx) => (
                  <div key={idx} className="flex justify-between items-center border-b border-estofado-100 py-3">
                    <div>
                      <p className="text-sm text-madeira-800">
                        {item.quantidade}x {item.nome}
                        {item.tipoEntrega === "encomenda" && (
                          <span className="tag-encomenda ml-1">ENCOMENDA</span>
                        )}
                      </p>
                      <p className="text-xs text-madeira-500">
                        {formatarMoeda(item.valorUnitario)} un.{item.cor ? ` · ${item.cor}` : ""}
                      </p>
                      {item.observacao && (
                        <p className="text-xs text-madeira-700 mt-0.5">
                          Obs: <strong>{item.observacao}</strong>
                        </p>
                      )}
                      {!!item.desconto && item.desconto > 0 && (
                        <p className="text-xs text-green-700 mt-0.5">
                          Desconto: <strong>{formatarMoeda(item.desconto)}</strong>
                          {item.motivoDesconto ? ` (${item.motivoDesconto})` : ""}
                        </p>
                      )}
                    </div>
                    <div className="text-right">
                      <strong className="font-display block">
                        {formatarMoeda(item.valorUnitario * item.quantidade)}
                      </strong>
                      <div className="flex gap-2 justify-end">
                        <button
                          className="text-xs text-madeira-600"
                          onClick={() => editarItemDoCarrinho(idx)}
                        >
                          editar
                        </button>
                        <button
                          className="text-xs text-red-700"
                          onClick={() => removerDoCarrinho(idx)}
                        >
                          remover
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
            <div className="bg-madeira-50 px-5 py-4 border-t border-estofado-100 flex justify-between font-display text-lg">
              <span>Total</span>
              <span>{formatarMoeda(subtotalCarrinho)}</span>
            </div>
          </div>

          <div className="md:col-span-2 flex gap-3">
            <button className="btn-secundario" onClick={() => setPasso(1)}>
              Voltar
            </button>
            <button
              className="btn-primario"
              onClick={() => {
                if (carrinho.length === 0) {
                  alert("Adicione pelo menos um produto ao carrinho.");
                  return;
                }
                irParaPagamento();
              }}
            >
              Continuar para pagamento
            </button>
          </div>
        </div>
      )}

      {/* PASSO 3: PAGAMENTO */}
      {passo === 3 && (
        <div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mb-6">
            <div className="card p-5">
              <div className="flex justify-between items-center mb-4">
                <p className="font-display text-lg">Forma de pagamento</p>
                <div className="flex items-center gap-3">
                  {PAGAMENTO_NA_ENTREGA && pagamentos.length === 1 && (
                    <button className="text-xs text-madeira-700 font-semibold" onClick={iniciarPagamentoNaEntrega}>
                      💰 Parte agora + resto na entrega
                    </button>
                  )}
                  {pagamentos.length < 3 && (
                    <button className="text-xs text-madeira-700 font-semibold" onClick={adicionarFormaPagamento}>
                      + Dividir pagamento
                    </button>
                  )}
                </div>
              </div>

              <p className="text-xs text-madeira-500 mb-3">
                Preço à vista do carrinho: <strong>{formatarMoeda(subtotalAVista)}</strong> · Preço a prazo:{" "}
                <strong>{formatarMoeda(subtotalCarrinho)}</strong>
              </p>

              {pagamentos.map((p, idx) => (
                <div key={idx} className="border border-estofado-100 rounded p-3 mb-3">
                  {pagamentos.length > 1 && (
                    <div className="flex justify-between items-center mb-2">
                      <span className="text-xs font-semibold text-madeira-600">Pagamento {idx + 1}</span>
                      <button className="text-xs text-red-700" onClick={() => removerFormaPagamento(idx)}>
                        remover
                      </button>
                    </div>
                  )}
                  <select
                    className="input-base mb-2"
                    value={p.forma}
                    onChange={(e) =>
                      atualizarPagamento(idx, { forma: e.target.value as FormaPagamento, parcelas: 1 })
                    }
                  >
                    <option value="">Selecione a forma de pagamento</option>
                    <option value="Dinheiro">Dinheiro</option>
                    <option value="Pix">Pix</option>
                    <option value="Débito">Débito</option>
                    <option value="Crédito">Crédito</option>
                    <option value="Link">Link de pagamento</option>
                    {PAGAMENTO_NA_ENTREGA && pagamentos.length > 1 && (p.forma === "Na entrega" || !pagamentos.some((o) => o.forma === "Na entrega")) && (
                      <option value="Na entrega">Na entrega (paga quando receber o produto)</option>
                    )}
                  </select>

                  {(p.forma === "Crédito" || p.forma === "Link") && (
                    <label className="block mb-2">
                      <span className="text-xs text-madeira-600 mb-1 block">Parcelar em</span>
                      <select
                        className="input-base"
                        value={p.parcelas}
                        onChange={(e) => atualizarPagamento(idx, { parcelas: Number(e.target.value) })}
                      >
                        {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => {
                          // mostra quanto fica cada parcela (acréscimo de 10% já incluso a partir de 2x)
                          const totalN = valorSugerido(baseImplicita(p), p.forma, n);
                          return (
                            <option key={n} value={n}>
                              {n}x de {formatarMoeda(Math.round((totalN / n) * 100) / 100)}
                              {n === 1 ? " (à vista)" : ` (total ${formatarMoeda(totalN)})`}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                  )}

                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">
                      {p.forma === "Na entrega"
                        ? "Quanto o cliente vai pagar quando receber o produto (não entra no caixa agora)"
                        : "Quanto o cliente vai pagar nessa forma"}
                    </span>
                    <input
                      className={`input-base ${pagamentos.length === 1 ? "bg-madeira-50" : ""}`}
                      type="number"
                      step="0.01"
                      value={p.valor}
                      readOnly={pagamentos.length === 1}
                      title={pagamentos.length === 1 ? "Calculado automaticamente — use o desconto adicional abaixo se precisar mudar" : undefined}
                      onChange={(e) => {
                        if (pagamentos.length > 1) atualizarPagamento(idx, { valor: Number(e.target.value) || 0 });
                      }}
                    />
                  </label>
                </div>
              ))}

              {pagamentos.length === 1 && (
                <div className="mb-3 pt-3 border-t border-estofado-100">
                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">
                      Desconto adicional nessa venda (opcional)
                    </span>
                    <input
                      className="input-base"
                      type="number"
                      step="0.01"
                      min={0}
                      value={descontoVendaGeral}
                      onChange={(e) => atualizarDescontoVendaGeral(e.target.value)}
                    />
                  </label>
                  {parseFloat(descontoVendaGeral) > 0 && (
                    <label className="block mt-2">
                      <span className="text-xs text-madeira-600 mb-1 block">Motivo do desconto (obrigatório)</span>
                      <input
                        className="input-base"
                        placeholder="Ex: cliente fidelidade, avaria, negociação"
                        value={motivoDescontoVendaGeral}
                        onChange={(e) => setMotivoDescontoVendaGeral(e.target.value)}
                      />
                    </label>
                  )}
                  <label className="block mt-3">
                    <span className="text-xs text-madeira-600 mb-1 block">
                      Custo adicional nessa venda (frete, montagem etc. — opcional)
                    </span>
                    <input
                      className="input-base"
                      type="number"
                      step="0.01"
                      min={0}
                      value={custoAdicional}
                      onChange={(e) => atualizarCustoAdicional(e.target.value)}
                    />
                  </label>
                  {parseFloat(custoAdicional) > 0 && (
                    <label className="block mt-2">
                      <span className="text-xs text-madeira-600 mb-1 block">Descrição do custo (obrigatório)</span>
                      <input
                        className="input-base"
                        placeholder="Ex: frete até Simão Dias, montagem"
                        value={descricaoCustoAdicional}
                        onChange={(e) => setDescricaoCustoAdicional(e.target.value)}
                      />
                    </label>
                  )}
                </div>
              )}

              {pagamentos.length > 1 && calcularDescontoGeral().valor > 0 && (
                <div className="mb-3 pt-3 border-t border-estofado-100">
                  <p className="text-xs text-madeira-600 mb-2">
                    A soma dos pagamentos ficou {formatarMoeda(calcularDescontoGeral().valor)} abaixo do preço à
                    vista do carrinho — pra finalizar assim, precisa dizer o motivo (fica registrado na venda).
                  </p>
                  <label className="block">
                    <span className="text-xs text-madeira-600 mb-1 block">Motivo do desconto (obrigatório)</span>
                    <input
                      className="input-base"
                      placeholder="Ex: cliente fidelidade, avaria, negociação"
                      value={motivoDescontoVendaGeral}
                      onChange={(e) => setMotivoDescontoVendaGeral(e.target.value)}
                    />
                  </label>
                </div>
              )}

              {Math.abs(diferencaDoEsperado) > 0.5 && (
                <p className="text-xs text-madeira-500 mb-2">
                  {diferencaDoEsperado > 0
                    ? `O total digitado está ${formatarMoeda(diferencaDoEsperado)} acima do preço à vista (normal se tiver parte parcelada).`
                    : `O total digitado está ${formatarMoeda(Math.abs(diferencaDoEsperado))} abaixo do preço à vista — confira se não esqueceu de somar alguma parte.`}
                </p>
              )}

            </div>

            <div className="card p-5">
              <p className="font-display text-lg mb-4">Totais</p>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-madeira-600">Valor a prazo</span>
                  <span>{formatarMoeda(subtotalCarrinho)}</span>
                </div>
                <div className="flex justify-between text-green-700">
                  <span>Desconto à vista</span>
                  <span>
                    {subtotalCarrinho - subtotalAVista > 0
                      ? `− ${formatarMoeda(subtotalCarrinho - subtotalAVista)}`
                      : formatarMoeda(0)}
                  </span>
                </div>
                <div className="flex justify-between pb-2 border-b border-estofado-100">
                  <span className="text-madeira-600">Valor à vista</span>
                  <span className="font-semibold">{formatarMoeda(subtotalAVista)}</span>
                </div>
                {acrescimo > 0 && (
                  <div className="flex justify-between">
                    <span className="text-madeira-600">Acréscimo (parte parcelada)</span>
                    <span>+ {formatarMoeda(acrescimo)}</span>
                  </div>
                )}
                <div className="flex justify-between font-display text-lg pt-2 border-t border-estofado-100">
                  <span>Total a pagar</span>
                  <span>{formatarMoeda(total)}</span>
                </div>
              </div>

              {(carrinho.some((i) => i.tipoEntrega === "encomenda" || i.quantidadeEntrega > 0 || i.retirada)) && (
                <div className="mt-4 pt-4 border-t border-estofado-100">
                  <span className="text-xs text-madeira-600 mb-1 block">
                    Prazo máximo de entrega
                    {precisaPrazoObrigatorio() ? " *" : " (deixe hoje se o cliente já vai levar agora)"}
                  </span>
                  <div className="flex flex-wrap gap-2 mb-2">
                    {[6, 10, 15].map((dias) => (
                      <button
                        key={dias}
                        type="button"
                        className={`text-xs px-3 py-1.5 rounded-full border ${
                          prazoDiasUteis === dias
                            ? "bg-madeira-700 text-white border-madeira-700"
                            : "border-madeira-300 text-madeira-600"
                        }`}
                        onClick={() => {
                          setPrazoDiasUteis(dias);
                          setPrazoEntregaMaximo(somarDiasUteis(dias));
                        }}
                      >
                        {dias} dias úteis
                      </button>
                    ))}
                  </div>
                  <input
                    className="input-base"
                    type="date"
                    value={prazoEntregaMaximo}
                    onChange={(e) => {
                      setPrazoEntregaMaximo(e.target.value);
                      setPrazoDiasUteis(null); // escolheu uma data manual — não é mais um preset de dias úteis
                    }}
                  />
                </div>
              )}

              {pagamentos.length > 1 && (
                <div className="mt-4 pt-4 border-t border-estofado-100 space-y-1">
                  <p className="text-xs font-semibold text-madeira-600 mb-1">Como fica dividido</p>
                  {pagamentos.map((p, idx) => (
                    <div key={idx} className="flex justify-between text-sm">
                      <span className="text-madeira-600">
                        {p.forma || "—"}
                        {(p.forma === "Crédito" || p.forma === "Link") && p.parcelas > 1 ? ` ${p.parcelas}x` : ""}
                      </span>
                      <span>{formatarMoeda(p.valor)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <p className="text-sm font-semibold text-madeira-700 mb-2">Itens da compra</p>
          <div className="card overflow-hidden mb-6">
            <table className="w-full text-sm">
              <thead className="bg-madeira-50 text-left">
                <tr>
                  <th className="px-4 py-2">Produto</th>
                  <th className="px-4 py-2">Qtd.</th>
                  <th className="px-4 py-2 text-right">Valor un.</th>
                  <th className="px-4 py-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody>
                {carrinho.map((item, idx) => (
                  <tr key={idx} className="border-t border-estofado-100">
                    <td className="px-4 py-2">
                      {item.nome}
                      {item.tipoEntrega === "encomenda" && (
                        <span className="tag-encomenda ml-1">ENCOMENDA</span>
                      )}
                      {item.cor && <span className="block text-xs text-madeira-500">{item.cor}</span>}
                      {item.observacao && (
                        <span className="block text-xs text-madeira-700">
                          Obs: <strong>{item.observacao}</strong>
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2">{item.quantidade}</td>
                    <td className="px-4 py-2 text-right">{formatarMoeda(item.valorUnitario)}</td>
                    <td className="px-4 py-2 text-right">
                      {formatarMoeda(item.valorUnitario * item.quantidade)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex gap-3">
            <button className="btn-secundario" onClick={() => setPasso(2)}>
              Voltar
            </button>
            <button
              className="btn-perigo"
              onClick={() => {
                if (confirm("Cancelar essa venda? Os produtos do carrinho serão perdidos.")) {
                  novaVenda();
                }
              }}
            >
              ✕ Cancelar
            </button>
            <button className="btn-primario" disabled={salvando} onClick={finalizarVenda}>
              {salvando ? "Salvando..." : "✓ Finalizar"}
            </button>
          </div>
        </div>
      )}

      {/* PASSO 4: CONCLUÍDA */}
      {passo === 4 && vendaConcluida && (
        <div className="card p-6 max-w-lg">
          <p className="font-display text-lg mb-1">✅ Venda concluída</p>
          <p className="text-sm text-madeira-500 mb-4">Pedido #{vendaConcluida.numeroPedido}</p>
          <div className="bg-madeira-50 rounded p-4 mb-4">
            <p className="text-xs text-madeira-500">Cliente</p>
            <p className="font-display">{vendaSemCliente ? "Venda sem cliente" : nome}</p>
          </div>
          <p className="font-display text-2xl mb-6">{formatarMoeda(vendaConcluida.total)}</p>
          <div className="flex gap-3">
            <button
              className="btn-secundario"
              onClick={() => {
                setFormatoImpressao("a4");
                definirTamanhoPagina("a4");
                setTimeout(async () => {
                  await ajustarEscalaImpressaoA4();
                  window.print();
                }, 50);
              }}
            >
              🖨 Imprimir comprovante
            </button>
            <button
              className="btn-secundario"
              onClick={() => {
                setFormatoImpressao("cupom88");
                definirTamanhoPagina("cupom88");
                setTimeout(async () => {
                  await aguardarFotosDaImpressao();
                  window.print();
                }, 50);
              }}
              title="Imprimir cupom para impressora térmica 88mm"
            >
              🧾 Cupom 88mm
            </button>
            <button className="btn-primario" onClick={novaVenda}>
              Nova venda
            </button>
          </div>
        </div>
      )}

      {/* Área de impressão (via da loja + via do cliente, ou cupom 88mm) */}
      <div id="area-impressao" className={formatoImpressao === "cupom88" ? "cupom-88mm" : ""}>
        {vendaConcluida && formatoImpressao === "cupom88" && (
          <ComprovanteCupom88mm
            numeroPedido={vendaConcluida.numeroPedido}
            formaRecebimento={vendaConcluida.formaRecebimento}
            cliente={
              vendaSemCliente
                ? null
                : {
                    nome,
                    telefone:
                      celulares
                        .filter((c) => c.numero.trim())
                        .map((c) => (c.responsavel.trim() ? `${c.numero} (${c.responsavel.trim()})` : c.numero))
                        .join(", ") || null,
                    endereco,
                    numero: semNumero ? "S/N" : numero,
                    complemento,
                    cidade,
                    povoado: povoado || null,
                    bairro: bairro || null,
                  }
            }
            loja={lojaInfo}
            total={vendaConcluida.total}
            formaPagamento={vendaConcluida.forma}
            prazoEntregaMaximo={prazoEntregaMaximo || null}
            prazoDiasUteis={prazoDiasUteis}
            pagamentos={vendaConcluida.pagamentos.map((p) => ({
              forma: p.forma || "—",
              parcelas: p.parcelas,
              valorAPagar: p.valor,
            }))}
            descontoGeral={vendaConcluida.descontoGeral}
            motivoDescontoGeral={vendaConcluida.motivoDescontoGeral}
            custoAdicional={vendaConcluida.custoAdicional}
            descricaoCustoAdicional={vendaConcluida.descricaoCustoAdicional}
            itens={carrinho.map((item, idx) => ({
              id: String(idx),
              venda_id: "",
              produto_id: item.produtoId,
              nome_produto: item.nome,
              variante: item.cor,
              quantidade: item.quantidade,
              valor_unitario: item.valorUnitario,
              total: item.valorUnitario * item.quantidade,
              tipo_entrega: item.tipoEntrega,
              status_entrega: item.tipoEntrega === "encomenda" ? "encomenda" : null,
              retirada: item.retirada,
              quantidade_retirada: item.quantidadeRetirada,
              quantidade_entrega: item.quantidadeEntrega,
              data_entregue: null,
              trocado: false,
              observacao: item.observacao,
              desconto: item.desconto || 0,
              motivo_desconto: item.motivoDesconto,
              categoria: item.categoria,
              origem_deposito: item.origemDeposito || false,
              origem_loja_id: item.origemLojaId || null,
            }))}
          />
        )}
        {vendaConcluida && formatoImpressao === "a4" && (
          <ComprovanteImpressao
            numeroPedido={vendaConcluida.numeroPedido}
            formaRecebimento={vendaConcluida.formaRecebimento}
            rotaNome={vendaConcluida.rotaNome}
            rotaCor={vendaConcluida.rotaCor}
            descontoGeral={vendaConcluida.descontoGeral}
            motivoDescontoGeral={vendaConcluida.motivoDescontoGeral}
            custoAdicional={vendaConcluida.custoAdicional}
            descricaoCustoAdicional={vendaConcluida.descricaoCustoAdicional}
            cliente={{
              nome: vendaSemCliente ? "Venda sem cliente" : nome,
              cpf,
              telefone:
                      celulares
                        .filter((c) => c.numero.trim())
                        .map((c) => (c.responsavel.trim() ? `${c.numero} (${c.responsavel.trim()})` : c.numero))
                        .join(", ") || null,
              endereco,
              numero: semNumero ? "S/N" : numero,
              complemento,
              cidade,
              povoado: povoado || null,
              bairro: bairro || null,
            }}
            loja={lojaInfo}
            lojasPorId={Object.fromEntries(todasLojas.map((l) => [l.id, l.nome]))}
            total={vendaConcluida.total}
            formaPagamento={vendaConcluida.forma}
            pagamentos={vendaConcluida.pagamentos.map((p) => ({
              forma: p.forma || "—",
              parcelas: p.parcelas,
              valorAPagar: p.valor,
            }))}
            prazoEntregaMaximo={prazoEntregaMaximo || null}
            prazoDiasUteis={prazoDiasUteis}
            itens={carrinho.map((item, idx) => ({
              id: String(idx),
              venda_id: "",
              produto_id: item.produtoId,
              nome_produto: item.nome,
              variante: item.cor,
              quantidade: item.quantidade,
              valor_unitario: item.valorUnitario,
              total: item.valorUnitario * item.quantidade,
              tipo_entrega: item.tipoEntrega,
              status_entrega: item.tipoEntrega === "encomenda" ? "encomenda" : null,
              retirada: item.retirada,
              quantidade_retirada: item.quantidadeRetirada,
              quantidade_entrega: item.quantidadeEntrega,
              data_entregue: null,
              trocado: false,
              observacao: item.observacao,
              desconto: item.desconto || 0,
              motivo_desconto: item.motivoDesconto,
              categoria: item.categoria,
              origem_deposito: item.origemDeposito || false,
              origem_loja_id: item.origemLojaId || null,
            }))}
          />
        )}
      </div>
    </div>
  );
}

export default function VenderPage() {
  return (
    <Suspense fallback={<div className="p-8 text-madeira-500 text-sm">Carregando...</div>}>
      <VenderPageConteudo />
    </Suspense>
  );
}
