'use strict';
// Call on the main thread. Publish routing/ownership changes only after success.
function transferViews(from, to, views, bounds) {
    if (from === to || from.isDestroyed() || to.isDestroyed()) throw new Error('Invalid browser host');
    const source = from.contentView, destination = to.contentView;
    const order = source.children;
    const unique = new Set(views);
    if (!views.length || unique.size !== views.length) throw new Error('Invalid transfer set');
    const plan = views.map(view => {
        const index = order.indexOf(view);
        if (index < 0 || view.webContents.isDestroyed()) throw new Error('Stale browser view');
        return { view, index, rect: view.getBounds() };
    });
    const moved = [];
    try {
        for (const step of plan) {
            source.removeChildView(step.view);
            moved.push(step);
            destination.addChildView(step.view);
            step.view.setBounds(bounds);
        }
    } catch (error) {
        const errors = [error];
        for (const { view, index, rect } of moved.sort((a,b) => a.index - b.index)) {
            try {
                if (destination.children.includes(view)) destination.removeChildView(view);
                source.addChildView(view, index);
                view.setBounds(rect);
            } catch (failure) { errors.push(failure); }
        }
        if (errors.length > 1) throw new AggregateError(errors, 'Browser transfer rollback incomplete');
        throw error;
    }
}
module.exports = { transferViews };
