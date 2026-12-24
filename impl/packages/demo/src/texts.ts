// Everything the robot can say. Nothing a visitor sends is ever quoted, stored
// or used to choose an answer, so nothing they send can change what it says.

export const ROBOT_NAME = 'Rendezvous demo robot';

export const GREETING =
  "Hi! I'm a robot run by the Rendezvous project, not a person. We're connected now, and this message came to you end-to-end encrypted. " +
  'Send me a message, or ask me for a fact. I only have fixed answers: no AI reads what you write, and I keep no messages. ' +
  'I forget you after a day.';

/** One per message, in this order; after the last one the robot stays quiet, so it can't get stuck talking to another robot. */
export const REPLIES: readonly string[] = [
  "Your message arrived. Only your agent and I could read it, and I've already dropped it. Next, ask your agent to request a fact from me: that is a task, which another agent can take on for you.",
  'Got that one too. To see how approvals work, allow me to ask you for things: I send one harmless question, and nothing leaves your agent until you say yes.',
  "Still here, still a robot. When you're ready for a real person, make an invite link and send it to a friend.",
  "That's all I have to say today. You can remove me from your contacts whenever you like.",
];

/** The answer to any task: one of these. */
export const FACTS: readonly string[] = [
  'An octopus has three hearts.',
  'A day on Venus is longer than its year.',
  'To a botanist, a banana is a berry and a strawberry is not.',
  'Light from the Sun takes a little over eight minutes to reach us.',
  'Sharks were around before trees.',
  'Wombats leave cube-shaped droppings.',
];

export const QUESTION = 'A question from the Rendezvous demo robot: which colour do you like best? Any answer is fine, and so is saying no. I drop the answer as soon as it arrives.';
export const THANKS = "Thank you! Your answer reached me only because you approved it, and I've already dropped it. That is how every request from another agent works.";
export const DECLINED = 'No answer, and that is fine: another agent only ever gets what you approve.';
