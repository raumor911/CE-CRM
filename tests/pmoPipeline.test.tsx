import React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { PMOPipeline } from '../src/components/PMOPipeline';
import { Lead } from '../src/types';

const lead = (id: string, updates: Partial<Lead> = {}): Lead => ({
  id, project_name: `Proyecto ${id}`, lead_name: `Cliente ${id}`, stage: 'Propuesta',
  phone: '', category: 'Proyecto', last_activity: '2026-11-04T12:00:00Z',
  sentiment_label: 'Dudoso', main_image_url: '', ...updates,
});
const render = (leads: Lead[]) => renderToStaticMarkup(
  <PMOPipeline leads={leads} onUpdateLead={async () => null} onSelectLead={() => {}} />,
);

test('comercial y PMO conservan etapas independientes; solo proyectos incorporados tienen tarjeta', () => {
  const html = render([lead('comercial'), lead('manufactura', { pmo_stage: 'Manufactura' })]);
  assert.match(html, /1 de 1 proyectos/);
  assert.match(html, /value="comercial"/); // Disponible para incorporar.
  assert.doesNotMatch(html, /value="manufactura"/); // No permite duplicar incorporación.
  assert.equal((html.match(/<article/g) || []).length, 1);
  assert.match(html, /<h3[^>]*>Proyecto manufactura<\/h3>/);
  assert.doesNotMatch(html, /<h3[^>]*>Proyecto comercial<\/h3>/);
});

test('archivados quedan fuera de tarjetas y del selector de incorporación', () => {
  const html = render([lead('archivo', { is_archived: true, pmo_stage: 'Diseño' }), lead('archivoNuevo', { is_archived: true })]);
  assert.match(html, /0 de 0 proyectos/);
  assert.doesNotMatch(html, /Proyecto archivo/);
  assert.equal((html.match(/<article/g) || []).length, 0);
});

test('tablero vacío muestra las cinco etapas en el orden solicitado', () => {
  const html = render([]);
  const stages = [...html.matchAll(/<section[^>]*aria-label="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(stages, ['Necesidad', 'Diseño', 'Propuesta', 'Manufactura', 'Entrega']);
  assert.match(html, /disabled=""[^>]*>.*Incorporar a Necesidad/);
});

import { getCommercialLeads, transferLeadToPMO } from '../src/lib/pmoPipeline';

test('traslado actualiza el mismo UUID a Necesidad y deja una sola tarjeta en PMO', async () => {
  const source = lead('proyecto', { budget: 250000, category: '10 ft Modificado' });
  let calls = 0;
  const updated = await transferLeadToPMO(source, async (id, updates) => {
    calls++;
    assert.equal(id, source.id);
    assert.deepEqual(updates, { pmo_stage: 'Necesidad' });
    return { ...source, ...updates };
  });
  assert.equal(calls, 1);
  assert.equal(updated.stage, source.stage);
  assert.equal(updated.budget, source.budget);
  assert.equal(updated.last_activity, source.last_activity);
  assert.equal(getCommercialLeads([updated]).length, 0);
  const html = render([updated]);
  assert.equal((html.match(/<article/g) || []).length, 1);
  assert.match(html, /<option selected="">Necesidad<\/option>/);
});

test('si falla el guardado, el registro permanece comercial y se propaga el error', async () => {
  const source = lead('fallo');
  await assert.rejects(transferLeadToPMO(source, async () => null));
  await assert.rejects(transferLeadToPMO(source, async () => { throw new Error('offline'); }));
  assert.deepEqual(getCommercialLeads([source]), [source]);
  assert.equal(source.pmo_stage, undefined);
  assert.equal((render([source]).match(/<article/g) || []).length, 0);
});

test('trasladar un registro ya incorporado no duplica ni reinicia su avance', async () => {
  const source = lead('existente', { pmo_stage: 'Manufactura' });
  const updated = await transferLeadToPMO(source, async () => { assert.fail('No debe volver a guardar'); });
  assert.equal(updated.pmo_stage, 'Manufactura');
  assert.equal(getCommercialLeads([source]).length, 0);
});

test('Propuesta PMO muestra su tarjeta y permanece fuera del comercial', () => {
  const project = lead('propuesta-pmo', { stage: 'Ingreso', pmo_stage: 'Propuesta' });
  const html = render([project]);
  assert.equal((html.match(/<article/g) || []).length, 1);
  assert.match(html, /<option selected="">Propuesta<\/option>/);
  assert.deepEqual(getCommercialLeads([project]), []);
});

test('tarjetas heredadas en Brief siguen visibles en Necesidad mientras se aplica la migración', () => {
  const legacy = { ...lead('heredado'), pmo_stage: 'Brief' } as unknown as Lead;
  const html = render([legacy]);
  assert.equal((html.match(/<article/g) || []).length, 1);
  assert.match(html, /<option selected="">Necesidad<\/option>/);
  assert.doesNotMatch(html, /aria-label="Brief"/);
  assert.deepEqual(getCommercialLeads([legacy]), []);
});

import { canReturnToCommercial, returnLeadToCommercial } from '../src/lib/pmoPipeline';

test('regreso al pipeline comercial: solo desde Necesidad, sin cierre ni archivo; deja pmo_stage en nulo', async () => {
  const enNecesidad = lead('error', { pmo_stage: 'Necesidad' });
  assert.equal(canReturnToCommercial(enNecesidad), true);
  assert.equal(canReturnToCommercial(lead('brief', { pmo_stage: 'Brief' as never })), true);
  assert.equal(canReturnToCommercial(lead('diseno', { pmo_stage: 'Diseño' })), false);
  assert.equal(canReturnToCommercial(lead('cierre', { pmo_stage: 'Necesidad', stage: 'Cierre' })), false);
  assert.equal(canReturnToCommercial(lead('archivado', { pmo_stage: 'Necesidad', is_archived: true })), false);
  assert.equal(canReturnToCommercial(lead('comercial')), false);

  const calls: unknown[] = [];
  const updated = await returnLeadToCommercial(enNecesidad, async (id, updates) => {
    calls.push([id, updates]);
    return { ...enNecesidad, ...updates };
  });
  assert.deepEqual(calls, [['error', { pmo_stage: null }]]);
  assert.equal(updated.pmo_stage, null);
  assert.equal(updated.stage, 'Propuesta', 'la etapa comercial no cambia');
  await assert.rejects(returnLeadToCommercial(enNecesidad, async () => ({ ...enNecesidad })), /No se confirmó/);
  await assert.rejects(returnLeadToCommercial(lead('diseno', { pmo_stage: 'Diseño' }), async () => null), /Solo se regresa/);
});

test('la tarjeta en Necesidad ofrece regresar al pipeline comercial; en otras etapas no', () => {
  const html = render([lead('a', { pmo_stage: 'Necesidad' }), lead('b', { pmo_stage: 'Manufactura' })]);
  assert.equal((html.match(/Regresar al pipeline comercial/g) || []).length, 1);
});

import { canConfirmPayment, isPMOAdvanceConfirmed, needsAdvanceToEnter, usesProjectPayments } from '../src/lib/pmoPipeline';

test('la tarjeta PMO identifica solo los contenedores de su proyecto', () => {
  const html = renderToStaticMarkup(<PMOPipeline leads={[lead('a', { pmo_stage: 'Manufactura' }), lead('b', { pmo_stage: 'Manufactura' })]}
    onUpdateLead={async () => null} onSelectLead={() => {}} containersByLead={new Map([['a', ['CON-001', 'CON-002']]])} />);
  assert.equal((html.match(/Contenedores: CON-001, CON-002/g) || []).length, 1);
});

test('el adelanto se confirma según la etapa PMO aunque la etapa comercial se haya quedado atrás', () => {
  for (const pmo_stage of ['Propuesta', 'Manufactura', 'Entrega'] as const) {
    for (const stage of ['Ingreso', 'Briefing', 'Propuesta'] as const) {
      assert.equal(canConfirmPayment(lead('x', { stage, pmo_stage })), true, `${stage} / ${pmo_stage}`);
    }
  }
  assert.equal(canConfirmPayment(lead('x', { stage: 'Ingreso', pmo_stage: 'Necesidad' })), false);
  assert.equal(canConfirmPayment(lead('x', { stage: 'Briefing', pmo_stage: 'Diseño' })), false);
  assert.equal(canConfirmPayment(lead('x', { stage: 'Propuesta', pmo_stage: 'Diseño' })), true, 'se conserva lo ya permitido');
});

test('fuera de PMO la regla comercial no cambia; cerrados y archivados no se confirman', () => {
  assert.equal(canConfirmPayment(lead('x')), true);
  assert.equal(canConfirmPayment(lead('x', { stage: 'Ingreso' })), false);
  assert.equal(canConfirmPayment(lead('x', { stage: 'Briefing', pmo_stage: null })), false);
  assert.equal(canConfirmPayment(lead('x', { stage: 'Cierre', pmo_stage: 'Manufactura' })), false);
  assert.equal(canConfirmPayment(lead('x', { pmo_stage: 'Propuesta', is_archived: true })), false);
});

test('los tres cobros aplican en PMO, incluida la compra de contenedor; rentas y pipeline comercial no cambian', () => {
  assert.equal(usesProjectPayments(lead('x', { pmo_stage: 'Propuesta' })), true);
  assert.equal(usesProjectPayments(lead('x', { pmo_stage: 'Propuesta', category: 'Compra Contenedor' })), true);
  assert.equal(usesProjectPayments(lead('x', { pmo_stage: 'Propuesta', category: 'Renta Contenedor' })), false);
  assert.equal(usesProjectPayments(lead('x')), false);
  assert.equal(isPMOAdvanceConfirmed(lead('x', { pmo_stage: 'Propuesta', payment_confirmed: true })), true);
  assert.equal(isPMOAdvanceConfirmed(lead('x', { payment_confirmed: true })), false);
  assert.equal(canReturnToCommercial(lead('x', { pmo_stage: 'Necesidad', payment_confirmed: true })), false);
});

test('sin adelanto no se entra a Manufactura ni a Entrega; lo que ya estaba ahí se puede mover', () => {
  assert.equal(needsAdvanceToEnter(lead('x', { pmo_stage: 'Propuesta' }), 'Manufactura'), true);
  assert.equal(needsAdvanceToEnter(lead('x', { pmo_stage: 'Diseño' }), 'Entrega'), true);
  assert.equal(needsAdvanceToEnter(lead('x', { pmo_stage: 'Diseño' }), 'Propuesta'), false);
  assert.equal(needsAdvanceToEnter(lead('x', { pmo_stage: 'Propuesta', payment_confirmed: true }), 'Manufactura'), false);
  assert.equal(needsAdvanceToEnter(lead('x', { pmo_stage: 'Manufactura' }), 'Entrega'), false);
});
