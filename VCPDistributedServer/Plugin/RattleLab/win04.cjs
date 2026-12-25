'use strict';
const signatures = new Map([['pack',[2,8]],['wide',[2,64]],['pick',[2,64]],['five',[5,64]]]);
const report = 'pack 65536 PASS\nwide 10081 PASS\npick 10081 PASS\nfive 69049 PASS';
function inputs(name, values) {
  if (!signatures.has(name)) throw Error('UNKNOWN_FUNCTION');
  const [count,bits] = signatures.get(name);
  if (!Array.isArray(values) || values.length !== count) throw Error('ARITY');
  return values.map(v => {
    if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(v) || BigInt(v) >= (1n << BigInt(bits))) throw Error('INVALID_UINT');
    return v;
  });
}
module.exports = {inputs, report, signatures, dll:'90d385e782ecf40eda0699f5ba23a07858e862f6b9b2fe16ac31782db8cf3af1', verifier:'1bd4c76a6f3746aa64be1f9115008338629382e7ac918dc47148846428839940'};
