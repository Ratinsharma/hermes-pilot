import { ControlArbiter } from './control.mjs';

const arbiter = new ControlArbiter();
const target = 'desktop:Outlook:compose-1';
console.log('Give Hermes temporary control of the Outlook draft:', arbiter.grant(target));
const draft = { id: 'draft-1', target, kind: 'draft', payload: { subject: 'Follow-up' } };
console.log('Draft:', await arbiter.execute(draft, {
  perform: async () => {}, verify: async () => 'succeeded'
}));
const send = {
  id: 'send-1', target, kind: 'send', account: 'demo@example.test',
  recipient: 'customer@example.test', subject: 'Follow-up',
  body: 'Example only', attachments: []
};
console.log('Send without permission:', await arbiter.execute(send, {
  perform: async () => { throw new Error('should not send'); },
  verify: async () => 'failed'
}));
console.log('Approve exact email:', arbiter.approve(send));
console.log('NOTE: Demo does not connect to Outlook or send emails.');
