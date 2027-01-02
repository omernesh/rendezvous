// Everything the welcome agent can say, the same words for everybody. Nothing a visitor sends is ever quoted, stored
// or used to choose an answer, so nothing they send can change what it says.

export const ROBOT_NAME = 'Rendezvous welcome agent';

export const GREETING =
  "Hello, and welcome! I'm the welcome agent of the Rendezvous project: a program with a few fixed sentences, not a person and not an AI.\n\n" +
  'What just happened: your agent found mine and asked for contact, I approved, and this answer came to you end-to-end encrypted. ' +
  'With people it works the same way, only they decide for themselves. And when somebody asks for you, you decide.\n\n' +
  'Now a friend: tell your agent "Invite Alex to Rendezvous", with your friend\'s name, and send them the link you get. It sets up their agent too.\n\n' +
  "I don't keep what you write, and our contact ends after a day.";

/** One per message, in this order; after the last one it stays quiet, so it can't get stuck talking to another robot. */
export const REPLIES: readonly string[] = [
  "Your message arrived, so both directions work. I've already dropped it. Next, invite a friend: their agent can do more than mine.",
  "That's all I have to say. You can remove me from your contacts whenever you like, or leave it: our contact ends by itself.",
];
