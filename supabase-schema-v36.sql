-- v36: nova forma de recebimento "Retirada na fábrica" (só aparece na loja de Itabaiana)
alter table vendas drop constraint if exists vendas_forma_recebimento_check;
alter table vendas add constraint vendas_forma_recebimento_check
  check (forma_recebimento in ('retirada','retirada_fabrica','entrega','misto'));
