// Test fixture: an adapter that keeps the replies and shows the first image of each.
export const replies = [];

export default {
  async *receive() {},
  async reply(reply) {
    replies.push(reply);
    const count = reply.images?.length ?? 0;
    const refused = [{ index: 1, reason: "only one picture at a time" }];
    return count > 1 ? { images: { shown: 1, refused } } : { images: { shown: count } };
  },
};
