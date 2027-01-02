# {{name}}'s receipts: one for every order published to the topic. Yours to change: send it by e-mail, or keep it in a
# bucket.
from orders import each


def handler(event, context):
    return each(event, receipt)


def receipt(order):
    customer, total = order.get("customer"), order.get("total")
    if not isinstance(customer, str) or not customer:
        raise ValueError("No customer to make the receipt for")
    if not isinstance(total, (int, float)):
        raise ValueError("No total to write on the receipt")
    return f"A receipt of {total:.3f} TND for {customer}"
