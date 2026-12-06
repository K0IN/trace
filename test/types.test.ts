import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callers, fn, show, workspace } from './helpers';

const names = (g: ReturnType<typeof callers>) => g.map((x) => x.caller.qualified).sort();

// Mirrors a real report: one service method name shared by 41 functions.
const distractors = Array.from(
  { length: 14 },
  (_, i) => `type Other${i} struct{}\nfunc (o *Other${i}) Issue(k string) error { return nil }`,
).join('\n');

const WS = {
  'ca/cert.go': `package ca
type CaService struct{ db DB }
func NewCaService() *CaService { return &CaService{} }
func (s *CaService) Issue(k string) error { return nil }
func (s *CaService) Revoke(k string) error { return nil }
`,
  'ca/iface.go': `package ca
type Issuer interface {
	Issue(k string) error
	Revoke(k string) error
}
`,
  'ca/mock_ca.go': `package ca
type MockCaService struct{}
func (m *MockCaService) Issue(k string) error { return nil }
func (m *MockCaService) Revoke(k string) error { return nil }
`,
  'ca/others.go': `package ca\n${distractors}\ntype Other struct{}\nfunc (o *Other) Issue(k string) error { return nil }\n`,
  'api/handler.go': `package api
import "ex.com/app/ca"
type Handler struct {
	svc  *ca.CaService
	iss  ca.Issuer
	other ca.Other
}
func (h *Handler) ViaField()     { h.svc.Issue("a") }
func (h *Handler) ViaInterface() { h.iss.Issue("b") }
func ViaParam(c *ca.CaService)   { c.Issue("c") }
func ViaCtor()                   { c := ca.NewCaService(); c.Issue("d") }
func ViaLiteral()                { c := &ca.CaService{}; c.Issue("e") }
func ViaVar()                    { var c ca.CaService; c.Issue("f") }
func NotOurs(o ca.Other)         { o.Issue("g") }
func Library(ctx context.Context) { ctx.Done() }
`,
};

test('Go: receiver types narrow a method name shared by dozens of types (params, fields, constructors, interfaces)', async () => {
  const ix = await workspace(WS);
  const got = callers(ix, 'CaService.Issue', 'ca/cert.go');
  assert.deepEqual(names(got), [
    'Handler.ViaField',
    'Handler.ViaInterface',
    'ViaCtor',
    'ViaLiteral',
    'ViaParam',
    'ViaVar',
  ]);
  // the others' own `Issue` is not ours, and the mock is not credited for real calls
  assert.deepEqual(names(callers(ix, 'Other.Issue')), ['NotOurs']);
  assert.deepEqual(names(callers(ix, 'MockCaService.Issue')), []);
  assert.deepEqual(show(callers(ix, 'CaService.Issue')).length, 6);
});

test('direct receiver types are exact; interface calls stay "likely"/"ambiguous", never silently dropped', async () => {
  const ix = await workspace(WS);
  const got = callers(ix, 'CaService.Issue', 'ca/cert.go');
  const conf = (n: string) => got.find((g) => g.caller.qualified === n)?.confidence;
  assert.equal(conf('ViaParam'), 'exact');
  assert.equal(conf('ViaCtor'), 'exact');
  assert.equal(conf('Handler.ViaField'), 'exact');
  assert.notEqual(conf('Handler.ViaInterface'), undefined); // via the interface: real impl + (demoted) mock
});

test('library receiver types are not attributed to same-named workspace methods', async () => {
  const ix = await workspace({
    ...WS,
    'ca/ctx.go': `package ca\ntype Task struct{}\nfunc (t *Task) Done() {}\n`,
  });
  assert.deepEqual(names(callers(ix, 'Task.Done')), []); // `ctx.Done()` is context.Context's
});

test('match by name counts untyped same-name calls instead of leaving them unattributed', async () => {
  const ix = await workspace({
    ...WS,
    'api/untyped.go': `package api\nfunc Untyped() { build().Issue("x") }\n`,
  });
  const target = () => callers(ix, 'CaService.Issue', 'ca/cert.go');
  assert.ok(!names(target()).includes('Untyped'));
  assert.ok((ix.index.droppedCalls(fn(ix, 'CaService.Issue', 'ca/cert.go'))?.sites ?? 0) >= 1);

  ix.index.matchByName = true;
  const got = target();
  const hit = got.find((g) => g.caller.qualified === 'Untyped');
  assert.equal(hit?.confidence, 'ambiguous');
  assert.equal(ix.index.droppedCalls(fn(ix, 'CaService.Issue', 'ca/cert.go')), undefined);
  // typed calls keep their precision; library receivers stay excluded
  assert.deepEqual(names(callers(ix, 'Other.Issue')).includes('NotOurs'), true);

  ix.index.matchByName = false;
  assert.ok(!names(target()).includes('Untyped'));
});

test('Go: locals copied from fields, method results and package-level vars in other files are typed', async () => {
  const ix = await workspace({
    ...WS,
    'api/globals.go': `package api\nimport "ex.com/app/ca"\nvar defaultCA = ca.NewCaService()\nvar plainCA *ca.CaService\n`,
    'api/more.go': `package api
import "ex.com/app/ca"
type Server struct{ deps *Deps }
type Deps struct{ CA *ca.CaService }
func (s *Server) getCA() *ca.CaService { return s.deps.CA }
func (s *Server) Alias()   { c := s.deps.CA; c.Issue("1") }
func (s *Server) Result()  { c := s.getCA(); c.Issue("2") }
func (s *Server) Result2() { c, err := s.getCA(), error(nil); _ = err; c.Issue("3") }
func UsesGlobal()          { defaultCA.Issue("4") }
func UsesGlobal2()         { plainCA.Issue("5") }
func ViaChain(d *Deps)     { d.CA.Issue("6") }
`,
  });
  const got = callers(ix, 'CaService.Issue', 'ca/cert.go');
  for (const n of ['Server.Alias', 'Server.Result', 'Server.Result2', 'UsesGlobal', 'UsesGlobal2', 'ViaChain']) {
    const g = got.find((x) => x.caller.qualified === n);
    assert.ok(g, `${n} attributed`);
    assert.equal(g?.confidence, 'exact', n);
  }
  assert.deepEqual(names(callers(ix, 'Other.Issue')), ['NotOurs']);
});

test('untyped calls over the candidate cap are narrowed to packages the caller can see', async () => {
  const { 'ca/others.go': _drop, ...rest } = WS;
  const ix = await workspace({
    ...rest,
    'ca/other.go': `package ca\ntype Other struct{}\nfunc (o *Other) Issue(k string) error { return nil }\n`,
    'far/others.go': `package far\n${distractors}\n`,
    'api/untyped.go': `package api\nimport "ex.com/app/ca"\nvar _ = ca.NewCaService\nfunc Untyped() { build().Issue("x") }\n`,
  });
  const got = callers(ix, 'CaService.Issue', 'ca/cert.go');
  const hit = got.find((g) => g.caller.qualified === 'Untyped');
  assert.ok(hit, 'attributed without match-by-name');
  assert.equal(hit?.confidence, 'ambiguous');
  // the 14 look-alikes in a package the caller never imports are not credited
  assert.deepEqual(names(callers(ix, 'Other0.Issue')).includes('Untyped'), false);
});

test('match by name reaches through handler registrations and unresolvable imports at every level', async () => {
  const ix = await workspace({
    'svc/svc.go': `package svc\ntype Svc struct{}\nfunc (s *Svc) Issue() {}\n`,
    'api/handler.go': `package api
import "ex.com/app/svc"
type Handler struct{ s *svc.Svc }
func (h *Handler) Serve() { h.s.Issue() }
`,
    'api/routes.go': `package api
func Register(r Router, h *Handler) { r.POST("/issue", h.Serve) }
func Run() { Register(nil, nil) }
`,
    'cmd/main.go': `package main
import "vendor.example/lib"
func main() { lib.Run() }
`,
    'cmd/cobra.go': `package main
var cmd = &Command{Run: runIt}
func runIt() { Register(nil, nil) }
`,
  });
  const chain = () => ({
    serve: names(callers(ix, 'Handler.Serve')),
    reg: names(callers(ix, 'Register')),
    run: names(callers(ix, 'Run')),
  });
  assert.deepEqual(chain(), { serve: [], reg: ['Run'], run: [] });

  ix.index.matchByName = true;
  const got = chain();
  assert.deepEqual(got.serve, ['Register']); // method value handed to the router
  assert.ok(got.reg.includes('Run') && got.reg.includes('runIt'), 'both callers of Register');
  assert.deepEqual(got.run, ['main']); // import path outside the workspace, matched by name
  const edge = callers(ix, 'Handler.Serve')[0].edges[0];
  assert.equal(edge.site.ref, true);
});
